import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readClaudeMcp } from "../agents/claude.js";
import { CodexRegionError, codexTrusted, mcpServersBody, readCodexMcp, readCodexRegion, replaceCodexPart } from "../agents/codex.js";
import { editMcpJson, readMcpJson } from "../agents/pi.js";
import { activeAgents, envDir, loadRegistry, type Env } from "../agents/registry.js";
import { checkoutAt, discoverCheckouts, expandHome, type Checkout, type Device } from "../device.js";
import { commandMissing, runCommand, type Runner } from "../exec.js";
import { EditConflictError, editFile, TrackedPathError } from "../fsedit.js";
import { setMember } from "../jsonedit.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Unchanged } from "../output.js";
import { effective } from "../policy/resolve.js";
import type { McpDef, Policy } from "../policy/types.js";
import { saveState, type State } from "../state.js";
import { gitPath } from "../worktrees.js";
import { inside, trackedPaths, writeExclude, type ExcludeAction, type LinkScope } from "./links.js";

export type NativeServer = Record<string, unknown>;
type Servers = Record<string, NativeServer>;
type Codec = "json" | "codex" | "claude";

const FORMATS: Record<string, { codec: Codec; project: "worktree" | "checkout" }> = {
  "pi-adapter": { codec: "json", project: "worktree" },
  "mcp-json": { codec: "json", project: "worktree" },
  "codex-toml": { codec: "codex", project: "checkout" },
  claude: { codec: "claude", project: "checkout" },
};
const CODEX_PART = "mcp";
const CONNECTORS_KEY = "disableClaudeAiConnectors";

// desired holds resolved secret values: never serialize or log an action.
export interface McpFileAction {
  kind: "json" | "codex";
  file: string;
  scope: string;
  desired: Servers;
}

export interface ClaudeMcpAction {
  kind: "claude";
  claudeScope: "user" | "local";
  cwd: string | null;
  config: string;
  scope: string;
  desired: Servers;
}

export interface ConnectorsAction {
  kind: "connectors";
  file: string;
  disable: boolean;
}

export type McpAction = McpFileAction | ClaudeMcpAction | ConnectorsAction | ExcludeAction;

export interface McpPlan {
  actions: McpAction[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export interface McpResult {
  changed: Change[];
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

export interface McpPlanOptions {
  env?: Env;
  getSecret?: (name: string) => Promise<string | null>;
}

export interface McpApplyOptions {
  run?: Runner;
  beforeReplace?: (path: string) => void | Promise<void>;
}

const canon = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
};
const isEmpty = (v: unknown) => (Array.isArray(v) ? v.length === 0 : typeof v === "object" && v !== null && Object.keys(v).length === 0);

export function normalizeServer(s: NativeServer): NativeServer {
  const o = { ...s };
  if (o.type === "stdio") delete o.type;
  for (const k of ["args", "env"]) if (isEmpty(o[k])) delete o[k];
  return canon(o) as NativeServer;
}

export const serverHash = (s: NativeServer) => createHash("sha256").update(JSON.stringify(normalizeServer(s))).digest("hex");
const hashes = (servers: Servers) => Object.fromEntries(Object.entries(servers).map(([n, s]) => [n, serverHash(s)]));

export interface Reconcile {
  set: string[];
  remove: string[];
  hand: string[];
  collide: string[];
  own: Record<string, string>;
}

export function reconcile(current: Record<string, string>, desired: Servers, owned: Record<string, string>): Reconcile {
  const r: Reconcile = { set: [], remove: [], hand: [], collide: [], own: {} };
  for (const n of [...new Set([...Object.keys(desired), ...Object.keys(owned)])].sort()) {
    const c = current[n];
    const h = owned[n];
    if (desired[n]) {
      const d = serverHash(desired[n]);
      if (c === d) {
        if (h !== undefined) r.own[n] = d;
      } else if (c === undefined || c === h) {
        r.set.push(n);
        r.own[n] = d;
      } else if (h === undefined) r.collide.push(n);
      else {
        r.hand.push(n);
        r.own[n] = h;
      }
    } else if (c !== undefined && c === h) r.remove.push(n);
    else if (c !== undefined) {
      r.hand.push(n);
      r.own[n] = h!;
    }
  }
  return r;
}

const prefix = (loc: string) => `mcp:${loc}#`;
function ownedAt(state: State, loc: string): Record<string, string> {
  const p = prefix(loc);
  return Object.fromEntries(Object.entries(state.hashes).filter(([k]) => k.startsWith(p)).map(([k, v]) => [k.slice(p.length), v]));
}
function setOwned(state: State, loc: string, own: Record<string, string>) {
  for (const k of Object.keys(state.hashes)) if (k.startsWith(prefix(loc))) delete state.hashes[k];
  for (const [n, h] of Object.entries(own)) state.hashes[prefix(loc) + n] = h;
}
const ownedLocations = (state: State) =>
  [...new Set(Object.keys(state.hashes).filter((k) => k.startsWith("mcp:")).map((k) => k.slice(4, k.lastIndexOf("#"))))];
const locOf = (a: McpFileAction | ClaudeMcpAction) =>
  a.kind === "claude" ? (a.cwd === null ? "claude:user" : `claude:local:${a.cwd}`) : `${a.kind}:${a.file}`;

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function nativeDef(def: McpDef, codec: Codec, secrets: Record<string, string>): NativeServer {
  const home = (s: string) => s.split("{home}").join(homedir());
  const out: NativeServer = {};
  if (codec === "claude") out.type = def.url ? "http" : "stdio";
  if (def.command) out.command = home(def.command);
  if (def.args?.length) out.args = def.args.map(home);
  if (def.url) out.url = def.url;
  const env = Object.fromEntries((def.env ?? []).filter((n) => n in secrets).map((n) => [n, secrets[n]!]));
  if (Object.keys(env).length) out.env = env;
  return out;
}

interface FileView {
  current: Record<string, string>;
  owned: Record<string, string>;
}

function codexView(text: string, owned: Record<string, string>): FileView {
  const all = readCodexMcp(text);
  const part = readCodexRegion(text)[CODEX_PART];
  const mine = part ? readCodexMcp(part) : {};
  const outside = Object.keys(all).filter((n) => !(n in mine));
  return { current: hashes(all), owned: Object.fromEntries(Object.entries(owned).filter(([n]) => !outside.includes(n))) };
}

async function claudeCurrent(a: ClaudeMcpAction, owned: Record<string, string>): Promise<Record<string, string>> {
  try {
    const text = await readOrNull(a.config);
    return text === null ? {} : hashes(readClaudeMcp(text, a.cwd));
  } catch {
    return owned;
  }
}

async function preview(a: McpFileAction | ClaudeMcpAction, state: State): Promise<Reconcile> {
  const owned = ownedAt(state, locOf(a));
  if (a.kind === "claude") return reconcile(await claudeCurrent(a, owned), a.desired, owned);
  const text = await readOrNull(a.file);
  if (a.kind === "json") return reconcile(hashes(readMcpJson(text)), a.desired, owned);
  const v = codexView(text ?? "", owned);
  return reconcile(v.current, a.desired, v.owned);
}

type ConnectorStep = "set" | "remove" | "release" | "hand" | "same";
function connectorStep(cur: unknown, disable: boolean, owned: boolean): ConnectorStep {
  if (disable) {
    if (cur === true) return "same";
    if (cur === undefined) return "set";
    return "hand";
  }
  if (!owned) return "same";
  return cur === true ? "remove" : "release";
}
const settingsValue = (text: string | null): unknown =>
  text === null || text.trim() === "" ? undefined : (JSON.parse(text) as Record<string, unknown>)[CONNECTORS_KEY];
const connectorsOwned = (state: State, file: string) => state.keys[`connectors:${file}`] === "1";

export async function planMcp(
  policy: Policy, device: Device, scope: LinkScope, state: State, opts: McpPlanOptions = {},
): Promise<McpPlan> {
  const env = opts.env ?? process.env;
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const plan: McpPlan = { actions: [], needsYou: [], unchanged: [] };
  const said = new Set<string>();
  const need = (key: string, n: NeedsYou) => {
    if (!said.has(key)) plan.needsYou.push(n), said.add(key);
  };

  const secretCache = new Map<string, string | null>();
  const secretsFor = async (server: string, def: McpDef) => {
    const out: Record<string, string> = {};
    for (const n of def.env ?? []) {
      if (!secretCache.has(n)) secretCache.set(n, await (opts.getSecret ?? (async () => null))(n));
      const v = secretCache.get(n);
      if (v != null) out[n] = v;
      else need(`secret\0${server}\0${n}`, {
        reason_code: "credential_missing",
        action: `mcp:${server} is configured. Its local credential ${n} is missing; store ${n} in this device's credential store, then sync again.`,
      });
    }
    return out;
  };

  interface Target {
    action: McpFileAction | ClaudeMcpAction;
    base: string | null;
    checkout: Checkout | null;
  }
  const targets = new Map<string, Target>();
  const target = (t: Target) => {
    const key = locOf(t.action);
    if (!targets.has(key)) targets.set(key, t);
    return targets.get(key)!;
  };
  const claudeConfig = (a: string) => expandHome(registry[a]!.mcp.user ?? `${envDir(env, "CLAUDE_CONFIG_DIR", "~")}/.claude.json`);

  const place = async (agent: string, names: string[], scopeId: string, co: Checkout | null) => {
    const def = registry[agent]!;
    const fmt = FORMATS[def.mcp.format];
    for (const n of names.filter((x) => !policy.mcp[x])) {
      need(`undefined\0${n}`, { reason_code: "dependency_missing", action: `mcp:${n} is given by a rule, but ${NAME}.toml has no [mcp.${n}] definition. Define it or drop the rule.` });
    }
    const defined = names.filter((x) => policy.mcp[x]);
    if (!defined.length) return;
    if (!fmt) {
      need(`format\0${agent}`, { reason_code: "mcp_format_unsupported", agent, action: `${NAME} cannot write MCP format "${def.mcp.format}" for ${agent}; configure ${defined.join(", ")} by hand.` });
      return;
    }
    const spots: Target[] = [];
    if (fmt.codec === "claude") {
      spots.push({ action: { kind: "claude", claudeScope: co ? "local" : "user", cwd: co?.path ?? null, config: claudeConfig(agent), scope: scopeId, desired: {} }, base: co?.path ?? null, checkout: co });
    } else if (!co) {
      if (def.mcp.user) spots.push({ action: { kind: fmt.codec, file: expandHome(def.mcp.user), scope: scopeId, desired: {} }, base: null, checkout: null });
    } else if (def.mcp.project) {
      const bases = fmt.project === "checkout" ? [co.path] : co.worktrees;
      for (const b of bases) spots.push({ action: { kind: fmt.codec, file: join(b, def.mcp.project), scope: scopeId, desired: {} }, base: b, checkout: co });
    }
    for (const s of spots) {
      const t = target(s);
      for (const n of defined) t.action.desired[n] = nativeDef(policy.mcp[n]!, fmt.codec, await secretsFor(n, policy.mcp[n]!));
    }
  };

  const userNames = Object.fromEntries(agents.map((a) => [a, effective(policy, a, null).mcp]));
  if (scope === "all") for (const a of agents) await place(a, userNames[a]!, "user", null);
  const checkouts: Checkout[] = scope === "all" ? await discoverCheckouts(device) : [await checkoutAt(scope)];
  for (const co of checkouts) {
    for (const a of agents) {
      const user = new Set(userNames[a]);
      await place(a, effective(policy, a, co.identity).mcp.filter((n) => !user.has(n)), `repo:${co.identity ?? co.path}`, co);
    }
  }

  for (const loc of ownedLocations(state)) {
    if (targets.has(loc)) continue;
    const [codec, ...rest] = loc.split(":");
    const path = rest.join(":");
    const co = checkouts.find((c) => c.worktrees.some((w) => w === path || inside(w, path) || (codec === "claude" && path === `local:${c.path}`)));
    if (scope !== "all" && !co) continue;
    const base = co ? co.worktrees.find((w) => inside(w, path)) ?? co.path : null;
    if (codec === "claude") {
      const cwd = path === "user" ? null : path.slice("local:".length);
      target({ action: { kind: "claude", claudeScope: cwd ? "local" : "user", cwd, config: claudeConfig("claude"), scope: cwd ? `repo:${co?.identity ?? cwd}` : "user", desired: {} }, base, checkout: co ?? null });
    } else {
      target({ action: { kind: codec as "json" | "codex", file: path, scope: co ? `repo:${co.identity ?? co.path}` : "user", desired: {} }, base, checkout: co ?? null });
    }
  }

  const excludes = new Map<string, { co: Checkout; paths: string[] }>();
  for (const t of [...targets.values()].sort((x, y) => locOf(x.action).localeCompare(locOf(y.action)))) {
    const a = t.action;
    const items = Object.keys(a.desired).map((n) => `mcp:${n}`);
    if (a.kind !== "claude" && t.checkout && t.base) {
      const tracked = await trackedPaths(t.base, [a.file]);
      if (!tracked) {
        need(`tracked\0${t.base}`, { reason_code: "tracked_check_failed", scope: a.scope, action: `git ls-files failed in ${t.base}; fix the checkout, then sync again.` });
        continue;
      }
      if (tracked.size) {
        if (items.length) need(`tracked\0${a.file}`, { reason_code: "tracked_config", scope: a.scope, action: `${a.file} is tracked. ${NAME} will not write ${items.join(", ")} there; add them through repo review.` });
        continue;
      }
    }
    let r: Reconcile;
    try {
      r = await preview(a, state);
    } catch (e) {
      need(`read\0${locOf(a)}`, { reason_code: "mcp_failed", scope: a.scope, action: `Could not read ${a.kind === "claude" ? a.config : a.file} (${(e as Error).message}); fix it, then sync again.` });
      continue;
    }
    if (a.kind === "codex" && t.checkout && items.length) {
      const config = expandHome(registry.codex?.mcp.user ?? `${envDir(env, "CODEX_HOME", "~/.codex")}/config.toml`);
      if (!codexTrusted((await readOrNull(config).catch(() => null)) ?? "", t.checkout.path)) {
        need(`trust\0${t.checkout.path}`, {
          reason_code: "codex_untrusted", agent: "codex", scope: a.scope,
          action: `Codex ignores ${a.file} until it trusts ${t.checkout.path}. Open Codex there and trust the project.`,
        });
      }
    }
    const owned = ownedAt(state, locOf(a));
    const quiet = !r.set.length && !r.remove.length && !r.hand.length && !r.collide.length &&
      JSON.stringify(r.own) === JSON.stringify(Object.fromEntries(Object.entries(owned).sort()));
    if (quiet) {
      if (items.length) plan.unchanged.push({ items, reason_code: "in_sync", reason: `${a.kind === "claude" ? `Claude ${a.claudeScope} scope` : a.file} already matches ${NAME}.toml` });
    } else {
      plan.actions.push(a);
      if (a.kind !== "claude" && t.checkout) {
        const x = excludes.get(t.checkout.path) ?? { co: t.checkout, paths: [] };
        if (items.length) x.paths.push(a.file);
        excludes.set(t.checkout.path, x);
      }
    }
  }

  if (scope === "all") {
    const claudeAgents = agents.filter((a) => registry[a]!.mcp.format === "claude");
    if (claudeAgents.length) {
      const file = expandHome(join(envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude"), "settings.json"));
      const disable = claudeAgents.some((a) => registry[a]!.connectors === "off");
      try {
        const step = connectorStep(settingsValue(await readOrNull(file)), disable, connectorsOwned(state, file));
        if (step === "same") {
          if (disable) plan.unchanged.push({ items: [CONNECTORS_KEY], reason_code: "in_sync", reason: `${file} already disables claude.ai connectors` });
        } else plan.actions.push({ kind: "connectors", file, disable });
      } catch (e) {
        need(`read\0${file}`, { reason_code: "mcp_failed", action: `Could not read ${file} (${(e as Error).message}); fix it, then sync again.` });
      }
      if (disable) {
        for (const [id, e] of Object.entries(policy.external)) {
          const connector = id.startsWith("connector:") || (/claude\.ai/i.test(e.owner ?? "") && e.provides.some((p) => p.startsWith("mcp:")));
          if (connector) plan.unchanged.push({ items: e.provides.length ? [...e.provides] : [id], reason_code: "connectors_off", reason: `${id} is a claude.ai connector; [agents.claude] connectors = "off" keeps it off` });
        }
      }
    }
  }

  for (const { co, paths } of excludes.values()) {
    plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees, paths });
  }
  return plan;
}

const errText = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

export async function applyMcp(actions: McpAction[], state: State, opts: McpApplyOptions = {}): Promise<McpResult> {
  const out: McpResult = { changed: [], needsYou: [], unchanged: [] };
  const run = opts.run ?? runCommand;
  const where = (a: McpFileAction | ClaudeMcpAction) => (a.kind === "claude" ? `Claude ${a.claudeScope} scope${a.cwd ? ` in ${a.cwd}` : ""}` : a.file);
  const report = (a: McpFileAction | ClaudeMcpAction, r: Reconcile, current: Record<string, string>) => {
    for (const n of r.set) out.changed.push({ operation: n in current ? "mcp_update" : "mcp_add", item: `mcp:${n}`, summary: `Wrote mcp:${n} to ${where(a)}` });
    for (const n of r.remove) out.changed.push({ operation: "mcp_remove", item: `mcp:${n}`, summary: `Removed mcp:${n} from ${where(a)}` });
    for (const n of r.hand) {
      out.needsYou.push({ reason_code: "managed_field_changed", scope: a.scope, action: `${where(a)}: mcp:${n} changed outside ${NAME}. Choose which value to keep, then sync again.` });
    }
    for (const n of r.collide) {
      out.needsYou.push({ reason_code: "definition_conflict", scope: a.scope, action: `${where(a)} already defines mcp:${n} differently. Choose which definition to keep for mcp:${n}.` });
    }
  };
  const fail = (path: string, e: unknown) => {
    if (e instanceof TrackedPathError) out.needsYou.push({ reason_code: "tracked_config", action: `${path} is tracked. ${NAME} will not write it.` });
    else if (e instanceof EditConflictError) out.needsYou.push({ reason_code: "write_conflict", action: `${path} kept changing while ${NAME} wrote it; nothing was written. Sync again.` });
    else if (e instanceof CodexRegionError) out.needsYou.push({ reason_code: "managed_field_changed", action: `${path}: ${e.message}. Fix the ${NAME} region by hand or delete it, then sync again.` });
    else out.needsYou.push({ reason_code: "mcp_failed", action: `Could not update ${path} (${errText(e)}); fix it, then sync again.` });
  };

  const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
  const blocked: string[] = [];
  for (const x of excludes) {
    for (const p of x.paths) state.keys[`exclude:${p}`] = "1";
    try {
      await writeExclude(x, state);
    } catch (e) {
      blocked.push(...x.worktrees);
      for (const p of x.paths) delete state.keys[`exclude:${p}`];
      out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errText(e)}); fix it, then sync again.` });
    }
  }

  try {
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      if (a.kind === "connectors") {
        try {
          const owned = connectorsOwned(state, a.file);
          let step = "same" as ConnectorStep;
          await editFile(a.file, (cur) => {
            step = connectorStep(settingsValue(cur), a.disable, owned);
            if (step === "set") return cur === null || cur.trim() === "" ? `{\n  "${CONNECTORS_KEY}": true\n}\n` : setMember(cur, CONNECTORS_KEY, true);
            if (step === "remove") return setMember(cur!, CONNECTORS_KEY, undefined);
            return undefined;
          }, opts);
          if (step === "set") state.keys[`connectors:${a.file}`] = "1";
          if (step === "remove" || step === "release") delete state.keys[`connectors:${a.file}`];
          if (step === "set" || step === "remove") {
            out.changed.push({ operation: a.disable ? "connectors_off" : "connectors_on", item: CONNECTORS_KEY, summary: `${a.disable ? "Set" : "Removed"} ${CONNECTORS_KEY} in ${a.file}` });
          }
          if (step === "hand") {
            out.needsYou.push({ reason_code: "managed_field_changed", action: `${a.file}:${CONNECTORS_KEY} changed outside ${NAME}. Choose which value to keep, then sync again.` });
          }
        } catch (e) {
          fail(a.file, e);
        }
        continue;
      }

      const loc = locOf(a);
      const owned = ownedAt(state, loc);
      if (a.kind === "claude") {
        const current = await claudeCurrent(a, owned);
        const r = reconcile(current, a.desired, owned);
        const own = { ...r.own };
        const done: Reconcile = { ...r, set: [], remove: [] };
        const claude = (args: string[]) => run("claude", ["mcp", ...args], a.cwd ? { cwd: a.cwd } : {});
        const sc = ["-s", a.claudeScope];
        try {
          for (const n of r.remove) {
            const res = await claude(["remove", ...sc, n]);
            if (res.status === 0) done.remove.push(n);
            else {
              own[n] = owned[n]!;
              out.needsYou.push({ reason_code: "mcp_failed", scope: a.scope, action: `claude mcp remove ${n} failed (exit ${res.status}); remove it by hand, then sync again.` });
            }
          }
          for (const n of r.set) {
            if (n in current && (await claude(["remove", ...sc, n])).status !== 0) {
              own[n] = owned[n]!;
              out.needsYou.push({ reason_code: "mcp_failed", scope: a.scope, action: `claude mcp remove ${n} failed before an update; sync again.` });
              continue;
            }
            const res = await claude(["add-json", ...sc, n, JSON.stringify(a.desired[n])]);
            if (res.status === 0) done.set.push(n);
            else {
              delete own[n];
              if (/already exists/i.test(res.stderr)) done.collide.push(n);
              else out.needsYou.push({ reason_code: "mcp_failed", scope: a.scope, action: `claude mcp add-json ${n} failed (exit ${res.status}); sync again.` });
            }
          }
        } catch (e) {
          if (!commandMissing(e)) throw e;
          for (const n of [...r.set, ...r.remove]) if (owned[n] !== undefined) own[n] = owned[n]!;
          else delete own[n];
          out.needsYou.push({ reason_code: "claude_missing", scope: a.scope, action: `The claude command was not found; install Claude Code or put it on PATH, then sync again.` });
        }
        setOwned(state, loc, own);
        report(a, done, current);
        continue;
      }

      if (blocked.some((w) => inside(w, a.file))) continue;
      try {
        let r: Reconcile | undefined;
        let current: Record<string, string> = {};
        await editFile(a.file, (cur) => {
          if (a.kind === "json") {
            const servers = readMcpJson(cur);
            current = hashes(servers);
            r = reconcile(current, a.desired, owned);
            if (!r.set.length && !r.remove.length) return undefined;
            return editMcpJson(cur, Object.fromEntries(r.set.map((n) => [n, a.desired[n]!])), r.remove);
          }
          const v = codexView(cur ?? "", owned);
          current = v.current;
          r = reconcile(v.current, a.desired, v.owned);
          if (r.hand.length || (!r.set.length && !r.remove.length)) return undefined;
          const mine = Object.fromEntries(Object.keys(r.own).filter((n) => a.desired[n]).map((n) => [n, a.desired[n]!]));
          const next = replaceCodexPart(cur ?? "", CODEX_PART, mcpServersBody(mine));
          return next.trim() === "" && cur !== null ? null : next;
        }, opts);
        if (a.kind === "codex" && r!.hand.length) r = { ...r!, set: [], remove: [], own: owned };
        setOwned(state, loc, r!.own);
        if (Object.keys(r!.own).length === 0) delete state.keys[`exclude:${a.file}`];
        report(a, r!, current);
      } catch (e) {
        fail(a.file, e);
      }
    }
  } finally {
    for (const x of excludes) {
      if (blocked.some((w) => x.worktrees.includes(w))) continue;
      try {
        await writeExclude(x, state);
      } catch (e) {
        out.needsYou.push({ reason_code: "exclude_failed", action: `Could not update ${x.file} (${errText(e)}); fix it, then sync again.` });
      }
    }
    saveState(state);
  }
  return out;
}
