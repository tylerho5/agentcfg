import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type { RunResult } from "../cli.js";
import { listText, loadWorkspace, pathInput, reloadOf, resolveRepo, type Workspace } from "../commands/common.js";
import { checkoutAt, configDir } from "../device.js";
import { SERVE_PID } from "../hooks/timer.js";
import { watchBuild } from "../hooks/watch.js";
import { NAME } from "../name.js";
import { agentLabel, jsonOf, renderText } from "../output.js";
import { everywhere, nowhere, sameReach } from "../policy/reach.js";
import { redactUrl } from "../redact.js";
import { changedSkillFolders, commitsBehind, refHead } from "../sources/cache.js";
import type { SyncDeps } from "../sync.js";
import type { CommandJson, DeviceView, Grid, Outcome, Overview, RunRequest, SourceDiffOutcome, SourceView, ToggleRequest } from "./api.js";
import { memoryView, trends } from "./health.js";
import { deviceTokenHashes, listenPlan, localUrl, readOrCreateToken, tokenAccepted } from "./hub.js";
import { grid, projects, toggle, USER_SCOPE, type Project } from "./model.js";
import { PAGE } from "./page.js";

// Runs one CLI command in-process through the CLI's own command path, as `runResult` does.
export type Exec = (argv: string[], deps: SyncDeps, o: { expect?: string }) => Promise<RunResult>;

export interface ServerOptions {
  token: string;
  // The skills repo whose recorded device token hashes the server also accepts.
  repo?: string;
  deps: SyncDeps;
  exec: Exec;
}

// The commands /api/run takes: the toggle verbs a confirmed plan reruns, the reads and sync the views show, and the
// source subcommands the Sources view offers. true allows every subcommand; a list allows only those.
const COMMANDS: Record<string, true | string[]> = {
  give: true, deny: true, explain: true, status: true, sync: true, log: true, source: ["on", "off", "update"],
};
const MAX_BODY = 64 * 1024;

// A write the CLI would apply at once (a narrow toggle, a pin update) runs at once. One the CLI says needs --yes comes back
// as a plan, and /api/run applies it only with the id the server issued for that exact argv, once, within PLAN_TTL_MS, and
// only if the command, after its pull and source fetch, still computes the plan digest the user was shown.
const PLAN_TTL_MS = 5 * 60_000;
const MAX_PLANS = 64;
const isChange = ([cmd, sub]: string[]) => cmd === "give" || cmd === "deny" || (cmd === "source" && ["on", "off", "update"].includes(sub ?? ""));

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly body?: unknown) {
    super(message);
  }
}

// tsc writes the client modules next to this one in dist; tests run this module from src, two levels down like dist.
const CLIENT: Record<string, URL> = Object.fromEntries(["client.js", "prose.js"].map((f) => [`GET /${f}`, new URL(`../../dist/dashboard/${f}`, import.meta.url)]));

function reachNote(ws: Workspace): string {
  const live = ws.agents.filter((a) => reloadOf(ws.registry[a]) === "live").map(agentLabel);
  const later = ws.agents.filter((a) => reloadOf(ws.registry[a]) !== "live").map(agentLabel);
  const written = "A change is written now for user scope and projects a session has opened on this device.";
  if (!later.length) return `${written} Every agent picks changes up live.`;
  return `${written} ${listText(later)} read changes at their next session start${live.length ? `; ${listText(live)} picks them up live` : ""}.`;
}

function overview(ws: Workspace): Overview {
  const d = ws.policy.dashboard;
  return {
    device: ws.device.device,
    hub: d ? { device: d.hub, url: d.url } : null,
    agents: ws.agents.map((id) => ({ id, label: agentLabel(id) })),
    projects: projects(ws),
    devices: [...new Set([ws.device.device, ...Object.keys(ws.inventory).sort()])],
    note: reachNote(ws),
  };
}

function devices(ws: Workspace): DeviceView[] {
  const self = ws.device.device;
  const names = [...new Set([self, ...Object.keys(ws.inventory).sort()])];
  return names.map((device) => {
    const inv = ws.inventory[device];
    return {
      device, self: device === self, hub: ws.policy.dashboard?.hub === device, observedAt: inv?.observedAt ?? "",
      plugins: (inv?.plugins ?? []).map((p) => ({ agent: p.agent, id: p.id, scope: p.scope, enabled: p.enabled })),
      external: Object.keys(inv?.external ?? {}).sort(),
    };
  });
}

// Reads only the source cache, so listing never waits on the network; Check upstream fetches through source diff.
async function sources(ws: Workspace): Promise<SourceView[]> {
  const entries = Object.entries(ws.policy.sources).sort(([a], [b]) => a.localeCompare(b));
  return Promise.all(entries.map(async ([alias, def]) => {
    const reach = ws.policy.reach[`source:${alias}`];
    const head = await refHead(alias, def.ref);
    const behind = head ? await commitsBehind(alias, def.pin, def.ref) : null;
    return {
      alias, repo: redactUrl(def.repo), ref: def.ref, follow: def.follow, pin: def.pin, head, behind,
      changedSkills: behind ? await changedSkillFolders(alias, def.pin, def.ref, def.skillsPath) : [],
      reach: sameReach(reach, everywhere()) ? "on" : sameReach(reach, nowhere()) ? "off" : "some",
      skillsPath: def.skillsPath, skills: def.skills, pick: def.pick ?? null, exclude: def.exclude, modes: def.modes,
    };
  }));
}

// A project by identity or checkout path, as the TUI's list and its typed-path box found one.
async function findProject(ws: Workspace, key: string): Promise<Project> {
  if (!key) return USER_SCOPE;
  const listed = projects(ws).find((p) => p.path === key || p.identity?.toLowerCase() === key.toLowerCase());
  if (listed) return listed;
  const ref = await resolveRepo(ws, key);
  if (!("identity" in ref)) throw new HttpError(404, ref.unchanged.map((u) => u.reason).join(" "));
  const path = pathInput(ws, key);
  const co = path ? await checkoutAt(path).catch(() => null) : null;
  return { name: co ? basename(co.path) : ref.identity.split("/").pop()!, identity: ref.identity, path: co?.path ?? null };
}

// argv is what the caller asked for, not the flags the server adds.
function outcome(argv: string[], r: RunResult): Outcome {
  const result = r.result ? ({ ...jsonOf(r.result), ...r.extra } as CommandJson) : null;
  return {
    argv, code: r.code, result,
    ...(result ? {} : { error: r.stderr.trim() || `exit ${r.code}` }),
    ...(r.needsYes ? { confirm: argv } : {}),
  };
}

const isBusy = (o: Outcome) => !!o.result?.unchanged.some((u) => u.reason_code === "sync_busy");

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseToggle(body: unknown): ToggleRequest {
  if (!isObject(body) || typeof body.project !== "string" || typeof body.item !== "string" || !strings(body.agents) || !body.agents.length) {
    throw new HttpError(400, "A toggle takes project (a string, empty for user scope), item and a non-empty agents list");
  }
  return { project: body.project, item: body.item, agents: body.agents };
}

function parseRun(body: unknown): RunRequest {
  if (!isObject(body) || !strings(body.argv) || !body.argv.length || (body.plan !== undefined && typeof body.plan !== "string")) {
    throw new HttpError(400, "A run takes argv, a non-empty list of strings, and an optional plan id");
  }
  const [cmd, sub] = body.argv as [string, string | undefined];
  const allowed = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd]! : null;
  if (!allowed || (allowed !== true && !allowed.includes(sub ?? ""))) {
    const runs = Object.entries(COMMANDS).map(([c, subs]) => (subs === true ? c : `${c} ${subs.join("|")}`));
    throw new HttpError(403, `The dashboard does not run ${body.argv.slice(0, 2).join(" ")}; it runs ${runs.join(", ")}`);
  }
  return { argv: body.argv, ...(body.plan !== undefined ? { plan: body.plan } : {}) };
}

// Writes run one at a time, so a toggle never reads the policy a concurrent write is halfway through.
function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const p = tail.then(job);
    tail = p.catch(() => undefined);
    return p;
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "Request body too large");
    chunks.push(c as Buffer);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The request body is not JSON");
  }
}

function send(res: ServerResponse, status: number, type: string, body: string) {
  res.writeHead(status, {
    "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, "application/json; charset=utf-8", JSON.stringify(value));

export function dashboardServer(o: ServerOptions): Server {
  const queue = serial();
  const workspace = async () => {
    const ws = await loadWorkspace(o.deps);
    if (!("policy" in ws)) throw new HttpError(503, renderText(ws).trim());
    return ws;
  };
  const call = async (argv: string[], flag?: "--dry-run" | "--yes", expect?: string) => {
    // No lock wait: the wait notice goes to the server's stderr, and a held lock should come back as busy at once.
    const r = await o.exec([...argv, "--json", ...(flag ? [flag] : [])], { ...o.deps, lockWaitMs: 0 }, { expect });
    return { out: outcome(argv, r), digest: r.planDigest };
  };
  const exec = async (argv: string[]) => (await call(argv)).out;

  // A plan id holds the digest the command computed for the plan it showed: its effect rows and the policy definitions of the items it touches.
  const plans = new Map<string, { argv: string; digest: string; expires: number }>();
  const issue = (argv: string[], digest: string): string => {
    const now = Date.now();
    for (const [id, p] of plans) if (p.expires <= now) plans.delete(id);
    while (plans.size >= MAX_PLANS) plans.delete(plans.keys().next().value!);
    const id = randomBytes(16).toString("hex");
    plans.set(id, { argv: JSON.stringify(argv), digest, expires: now + PLAN_TTL_MS });
    return id;
  };
  const withPlan = (argv: string[], r: { out: Outcome; digest?: string }): Outcome =>
    r.out.confirm && r.digest ? { ...r.out, plan: issue(argv, r.digest) } : r.out;
  // Runs inside the write queue. The CLI's own --dry-run writes nothing to the policy, the skills repo or agent config and skips the
  // pull guard; a source preview may still fetch into agentcfg's source cache to resolve the target it shows.
  const change = async (argv: string[], plan?: string): Promise<Outcome> => {
    if (plan !== undefined) {
      const issued = plans.get(plan);
      plans.delete(plan);
      if (!issued || issued.expires <= Date.now() || issued.argv !== JSON.stringify(argv)) {
        throw new HttpError(409, "This plan expired or was already used. Run the change again");
      }
      // The command pulls, resolves its sources and plans again, and writes only if that plan digests as the one shown.
      const done = await call(argv, "--yes", issued.digest);
      if (done.out.confirm) {
        const error = "The plan changed since you reviewed it, so nothing was applied. Review the new plan";
        throw new HttpError(409, error, { ...withPlan(argv, done), planChanged: true, error });
      }
      return done.out;
    }
    if (!isChange(argv)) return exec(argv);
    const shown = await call(argv, "--dry-run");
    if (shown.out.confirm) return withPlan(argv, shown);
    if (isBusy(shown.out)) return shown.out;
    return withPlan(argv, await call(argv));
  };

  const routes: Record<string, (q: URLSearchParams, body: unknown) => Promise<unknown>> = {
    "GET /api/overview": async () => overview(await workspace()),
    "GET /api/grid": async (q): Promise<Grid> => {
      const ws = await workspace();
      const project = await findProject(ws, q.get("project") ?? "");
      const device = q.get("device") || ws.device.device;
      return { project, device, rows: await grid(ws, project, device) };
    },
    "GET /api/devices": async () => devices(await workspace()),
    "GET /api/sources": async () => sources(await workspace()),
    // Reads only: neither queues behind a sync nor writes.
    "GET /api/memory": async () => memoryView(await workspace(), o.deps),
    "GET /api/trends": async (q) => {
      const days = Math.min(90, Math.max(7, Number(q.get("days")) || 14));
      return trends(await workspace(), days, (o.deps.clock ?? (() => new Date()))());
    },
    // Queued with the writes: the diff fetches into the source cache an update reads.
    "GET /api/sources/diff": async (q) => {
      const alias = q.get("alias") ?? "";
      if (!Object.hasOwn((await workspace()).policy.sources, alias)) throw new HttpError(404, `No source named ${alias} in the policy`);
      return queue(async (): Promise<SourceDiffOutcome> => exec(["source", "diff", alias]));
    },
    "POST /api/toggle": async (_q, body) => {
      const t = parseToggle(body);
      return queue(async (): Promise<Outcome> => {
        const ws = await workspace();
        const cmd = await toggle(ws, await findProject(ws, t.project), t.item, t.agents);
        return "refused" in cmd ? { argv: [], code: 2, result: null, refused: cmd.reason } : change(cmd.argv);
      });
    },
    "POST /api/run": async (_q, body) => {
      const r = parseRun(body);
      return queue(() => change(r.argv, r.plan));
    },
  };

  const fail = (res: ServerResponse, e: unknown) => {
    const status = e instanceof HttpError ? e.status : 500;
    const error = e instanceof Error ? e.message : String(e);
    if (res.headersSent) return void res.destroy();
    json(res, status, e instanceof HttpError && e.body !== undefined ? e.body : { error });
  };

  return createServer((req, res) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://dashboard");
      } catch {
        throw new HttpError(400, "The request URL is malformed");
      }
      const key = `${req.method} ${url.pathname}`;
      if (key === "GET /") return send(res, 200, "text/html; charset=utf-8", PAGE);
      if (Object.hasOwn(CLIENT, key)) {
        let client: string;
        try {
          client = readFileSync(CLIENT[key]!, "utf8");
        } catch {
          throw new HttpError(500, "The dashboard client is not built. Run npm run build");
        }
        return send(res, 200, "text/javascript; charset=utf-8", client);
      }
      if (key === "GET /api/health") return json(res, 200, { app: NAME });
      const route = routes[key];
      if (!route) return json(res, 404, { error: `No route for ${key}` });
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
      if (!auth || !tokenAccepted(auth[1]!, o.token, o.repo ? deviceTokenHashes(o.repo) : new Set())) return json(res, 401, { error: "Missing or wrong dashboard token" });
      readBody(req)
        .then((body) => route(url.searchParams, body))
        .then((value) => json(res, 200, value))
        .catch((e: unknown) => fail(res, e));
    } catch (e) {
      fail(res, e);
    }
  });
}

export interface ServeOptions {
  deps: SyncDeps;
  exec: Exec;
  host?: string;
  port?: number;
  // called once the server listens, with the local URL that carries the token
  onListen?: (url: string) => void | Promise<void>;
  out?: (line: string) => void;
}

// Runs the dashboard until SIGINT or SIGTERM, or until a new build replaces this one (the service manager restarts it).
export async function serveMain(o: ServeOptions): Promise<void> {
  const out = o.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const ws = await loadWorkspace(o.deps);
  if (!("policy" in ws)) throw new Error(renderText(ws).trim());
  const plan = listenPlan(ws.policy, ws.device.device, { host: o.host, port: o.port });
  if ("refused" in plan) throw new Error(plan.refused);
  const token = readOrCreateToken();
  const server = dashboardServer({ token, repo: ws.device.repo, deps: o.deps, exec: o.exec });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(plan.port, plan.host, () => resolve());
  });
  // The Windows launcher reads this to tell a live server from a crashed one; install --no-serve stops this pid.
  writeFileSync(join(configDir(), SERVE_PID), `${process.pid}\n`);
  const local = localUrl(plan.port, token);
  out(`Serving the ${NAME} dashboard for ${ws.device.device} on ${plan.host ?? "every interface"}, port ${plan.port}.`);
  out(`Open ${local}`);
  if (plan.hub?.device === ws.device.device) out(`Other devices open ${plan.hub.url}/#token=${token}`);
  await o.onListen?.(local);
  await new Promise<void>((resolve) => {
    const build = watchBuild({ onStale: () => stop() });
    const stop = () => {
      build.close();
      server.close();
      server.closeAllConnections();
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
