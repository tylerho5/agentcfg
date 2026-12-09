import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { CodexRegionError } from "../../agents/codex.js";
import { FormatError } from "../../agents/mcpserver.js";
import type { AgentDef, ManagedHooksLever } from "../../agents/registry.js";
import { expandHome } from "../../device.js";
import { editFile } from "../../fsedit.js";
import { setPath } from "../../jsonedit.js";
import { NAME } from "../../name.js";
import { explain } from "../../policy/resolve.js";
import type { HookDef, Policy } from "../../policy/types.js";
import type { State } from "../../state.js";
import { quotePath, type Launch, type Step } from "../launch.js";
import { editErrors } from "../session.js";
import { trustEntries, withTrust } from "./codex-trust.js";
import { DIALECTS, HOOK_PREFIX, type Dialect } from "./dialects.js";
import { piExtension } from "./pi-extension.js";

type Obj = Record<string, unknown>;
type Group = Obj & { hooks?: unknown };
// What a hook looks like in one agent's file: its event names, each with the group written under it.
type Entry = Record<string, Group>;
export type HookChange = "added" | "updated" | "removed";

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sha = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stateKey = (agent: string, name: string, file: string) => `hook:${agent}:${name}:${file}`;

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const joined = (base: string, rest: string) => (WINDOWS_ABSOLUTE.test(base) ? win32 : posix).join(base, rest);

// {library} is the device's skills repo, so one policy serves both machines; {home} and a leading ~ are the home folder.
export function expandHookValue(value: string, library: string, home = homedir()): string {
  const head = /^(\{library\}|\{home\}|~)(?=$|[\\/])/.exec(value);
  const v = head ? joined(head[1] === "{library}" ? library : home, value.slice(head[0].length)) : value;
  return v.split("{library}").join(library);
}

// An absolute Windows path keeps quotePath's forward slashes; any other argument is quoted for sh.
export function quoteArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32" && WINDOWS_ABSOLUTE.test(arg)) return quotePath(arg, platform);
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
}

export interface Resolved {
  name: string;
  def: HookDef;
  command: string;
  args: string[];
}

// A sibling of cli.js, spelled with the separators cli.js has.
export const runnerPath = (launch: Launch) => launch.cli.replace(/[^\\/]+$/, "hook-run.js");

// The line an agent runs: the runner, who it runs for, and the hook's own command.
export function hookCommand(agent: string, r: Resolved, launch: Launch, platform: NodeJS.Platform = process.platform): string {
  const flags = ["--timeout", String(r.def.timeout), ...(r.def.tools ? ["--tools", r.def.tools.join(",")] : [])];
  const own = [quoteArg(r.command, platform), ...r.args.map((a) => quoteArg(a, platform))];
  const line = [quotePath(launch.node, platform), quotePath(runnerPath(launch), platform), agent, r.name, ...flags, "--", ...own].join(" ");
  // PowerShell reads a line that starts with a quoted path as a string, so it needs the call operator to run it.
  return platform === "win32" && DIALECTS[agent]?.windowsShell === "powershell" ? `& ${line}` : line;
}

// undefined: no matcher, so every tool. null: none of the hook's tools exist for this agent.
function matcherFor(d: Dialect, tools: string[] | undefined): string | null | undefined {
  if (!tools) return undefined;
  const names = tools.flatMap((t) => (t === "shell" ? d.shellTools.map(escapeRe) : t === "mcp" ? (d.mcp === null ? [] : [d.mcp]) : [escapeRe(t)]));
  return names.length ? `^(?:${names.join("|")})$` : null;
}

// The agent's timeout leaves the runner room to stop the hook first and exit quietly.
const AGENT_SLACK = 2;

function entryFor(d: Dialect, agent: string, r: Resolved, launch: Launch, platform: NodeJS.Platform): Entry | null {
  const matcher = matcherFor(d, r.def.tools);
  if (matcher === null) return null;
  const group: Group = {
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [{ type: "command", command: hookCommand(agent, r, launch, platform), timeout: r.def.timeout + AGENT_SLACK }],
  };
  return Object.fromEntries(d.events[r.def.event].map((e) => [e, group]));
}

export interface HooksCtx {
  policy: Policy;
  registry: Record<string, AgentDef>;
  // the agents the policy turns on; every other agent in the registry only has its entries taken out
  agents: string[];
  state: State;
  launch: Launch;
  library: string;
  platform?: NodeJS.Platform;
  home?: string;
  // plan only: write nothing and leave the state alone
  dryRun?: boolean;
}

export interface HookOutcome {
  name: string;
  agent: string;
  file: string;
  kind: HookChange | "unchanged" | "failed";
}

export interface HooksResult extends Step {
  outcomes: HookOutcome[];
  // what a dry run found out of date besides the hooks themselves
  drift: string[];
}

interface Job {
  agent: string;
  lever: ManagedHooksLever;
  dialect: Dialect;
  file: string;
  // null: the hook is not wanted here, so its entry comes out
  wants: Map<string, Entry | null>;
  // the hash of each group agentcfg recorded writing, to the hook it belongs to
  byHash: Map<string, string>;
  // the extension text for each wanted hook (extension layout)
  texts: Map<string, string>;
  // the hook names agentcfg recorded writing
  known: string[];
}

interface Edit {
  text: string | null | undefined;
  changes: Map<string, HookChange>;
  // the hashes of what was written for each wanted hook, to record as owned
  written: Map<string, string[]>;
  // the hooks file as it stands after the edit
  doc: string;
}

// A handler is ours when its command runs the runner for this agent; the name follows the agent id.
const ownerOf = (agent: string) => (h: unknown): string | null => {
  const cmd = isObject(h) ? h.command : undefined;
  return typeof cmd === "string" ? new RegExp(`hook-run\\.js"? ${escapeRe(agent)} ([A-Za-z0-9_-]+)(?: |$)`).exec(cmd)?.[1] ?? null : null;
};

const allEvents = (d: Dialect) => Object.values(d.events).flat();

const wrapped = (e: Entry) => Object.fromEntries(Object.entries(e).sort().map(([ev, g]) => [ev, [g]]));

function classify(found: Record<string, unknown[]> | undefined, want: Entry | null | undefined): HookChange | undefined {
  const had = !!found && Object.keys(found).length > 0;
  if (!want) return had ? "removed" : undefined;
  if (!had) return "added";
  return JSON.stringify(Object.fromEntries(Object.entries(found!).sort())) === JSON.stringify(wrapped(want)) ? undefined : "updated";
}

function parseObject(text: string | null): { doc: Obj; original: string } {
  const original = text === null || text.trim() === "" ? "{}\n" : text;
  const doc = JSON.parse(original) as unknown;
  if (!isObject(doc)) throw new SyntaxError("not a JSON object");
  return { doc, original };
}

// Claude's settings.json and Codex's hooks.json: hooks.<Event> is a list of groups, and ours sit among the user's.
function editHooksObject(text: string | null, job: Job): Edit {
  const { doc, original } = parseObject(text);
  if (doc.hooks !== undefined && !isObject(doc.hooks)) throw new SyntaxError("hooks is not an object");
  const hooks: Obj = { ...(isObject(doc.hooks) ? doc.hooks : {}) };
  const mine = ownerOf(job.agent);
  const owner = (g: Group) => job.byHash.get(sha(g));
  const names = new Set(job.wants.keys());
  for (const groups of Object.values(hooks)) {
    for (const g of Array.isArray(groups) ? (groups as Group[]) : []) {
      const n = owner(g);
      if (n !== undefined) names.add(n);
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        const m = mine(h);
        if (m !== null) names.add(m);
      }
    }
  }
  const found = new Map<string, Record<string, Group[]>>();
  const kept = new Map<string, Entry>();
  let out = original;
  for (const event of new Set([...allEvents(job.dialect), ...Object.keys(hooks)])) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      if ([...names].some((n) => job.wants.get(n)?.[event])) throw new SyntaxError(`hooks.${event} is not a list`);
      continue;
    }
    let next = (current ?? []) as Group[];
    for (const name of names) {
      const ours: Group[] = [];
      const rest: Group[] = [];
      let slot = -1;
      for (const g of next) {
        const handlers = Array.isArray(g?.hooks) ? (g.hooks as unknown[]) : [];
        const own = handlers.filter((h) => mine(h) === name);
        const others = handlers.filter((h) => mine(h) !== name);
        if (owner(g) === name || (own.length > 0 && others.length === 0)) {
          ours.push(g);
          if (slot < 0) slot = rest.length;
        } else if (own.length > 0) {
          ours.push({ ...g, hooks: own });
          if (slot < 0) slot = rest.length;
          rest.push({ ...g, hooks: others });
        } else {
          rest.push(g);
        }
      }
      if (ours.length) found.set(name, { ...(found.get(name) ?? {}), [event]: ours });
      const want = job.wants.get(name)?.[event];
      if (want) {
        rest.splice(slot < 0 ? rest.length : slot, 0, want);
        kept.set(name, { ...(kept.get(name) ?? {}), [event]: want });
      }
      next = rest;
    }
    if (JSON.stringify(next) === JSON.stringify(current ?? [])) continue;
    if (next.length) {
      out = setPath(out, ["hooks", event], next);
      hooks[event] = next;
    } else {
      out = setPath(out, ["hooks", event], undefined);
      delete hooks[event];
    }
  }
  if (out !== original && doc.hooks !== undefined && !Object.keys(hooks).length) out = setPath(out, ["hooks"], undefined);
  const changes = new Map<string, HookChange>();
  const written = new Map<string, string[]>();
  for (const name of names) {
    const c = classify(found.get(name), job.wants.get(name));
    if (c) changes.set(name, c);
    const entry = kept.get(name);
    if (entry) written.set(name, Object.values(entry).map(sha).sort());
  }
  return { text: out === original ? undefined : out, changes, written, doc: out };
}

// Antigravity's hooks.json: a top-level member per named set of hooks, and agentcfg owns the ones it names.
function editNamedMembers(text: string | null, job: Job): Edit {
  const { doc, original } = parseObject(text);
  const names = new Set([...job.wants.keys(), ...Object.keys(doc).filter((k) => k.startsWith(HOOK_PREFIX)).map((k) => k.slice(HOOK_PREFIX.length))]);
  const changes = new Map<string, HookChange>();
  const written = new Map<string, string[]>();
  let out = original;
  for (const name of names) {
    const member = `${HOOK_PREFIX}${name}`;
    const have = isObject(doc[member]) ? (doc[member] as Record<string, unknown[]>) : undefined;
    const want = job.wants.get(name) ?? null;
    const value = want ? wrapped(want) : undefined;
    const c = classify(have, want);
    if (c) changes.set(name, c);
    if (value) written.set(name, [sha(value)]);
    if (JSON.stringify(doc[member]) !== JSON.stringify(value)) out = setPath(out, [member], value);
  }
  return { text: out === original ? undefined : out, changes, written, doc: out };
}

const readOrNull = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

const handled = (e: unknown) => editErrors(e) || e instanceof FormatError || e instanceof CodexRegionError;

const failure = (res: HooksResult, job: Job, names: string[], why: string, e: unknown) => {
  res.needsYou.push({
    reason_code: "agent_hook_failed", agent: job.agent,
    action: `Could not ${why} in ${job.file} (${(e as Error).message}); fix the file, then sync again.`,
  });
  for (const name of names) res.outcomes.push({ name, agent: job.agent, file: job.file, kind: "failed" });
};

const SUMMARY: Record<HookChange, (item: string, file: string) => string> = {
  added: (item, file) => `Added the ${item} hook to ${file}`,
  updated: (item, file) => `Updated the ${item} hook in ${file}`,
  removed: (item, file) => `Removed the ${item} hook from ${file}`,
};

function record(res: HooksResult, ctx: HooksCtx, job: Job, names: Iterable<string>, changes: Map<string, HookChange>, written: Map<string, string[]>) {
  for (const name of names) {
    const kind = changes.get(name);
    if (kind) res.changed.push({ operation: "hook", item: `hook:${name}`, summary: SUMMARY[kind](`hook:${name}`, job.file) });
    if (kind || job.wants.get(name)) res.outcomes.push({ name, agent: job.agent, file: job.file, kind: kind ?? "unchanged" });
    if (ctx.dryRun) continue;
    const key = stateKey(job.agent, name, job.file);
    const hashes = written.get(name);
    if (hashes) ctx.state.keys[key] = JSON.stringify(hashes);
    else delete ctx.state.keys[key];
  }
}

// config.toml records which hooks the user trusts; the entries agentcfg owns get their record here.
async function trustJob(job: Job, ctx: HooksCtx, res: HooksResult, doc: string) {
  const config = expandHome(job.lever.trust!.config);
  let stale: string[] = [];
  let wrote = false;
  const entries = trustEntries(job.file, doc, ownerOf(job.agent));
  const transform = (cur: string | null) => {
    const r = withTrust(cur, entries);
    stale = r.stale;
    return r.text;
  };
  try {
    // A config with nothing to change is only read, so a user with no hooks never gets a git check of it.
    wrote = transform(readOrNull(config)) !== undefined;
    if (wrote && !ctx.dryRun) await editFile(config, transform);
  } catch (e) {
    if (!handled(e)) throw e;
    res.needsYou.push({
      reason_code: "codex_hook_untrusted", agent: job.agent,
      action: `Could not record trust for ${[...new Set(entries.map((x) => x.name))].map((n) => `hook:${n}`).join(", ")} in ${config} (${(e as Error).message}); open /hooks in Codex and trust the hook.`,
    });
    return;
  }
  if (wrote && ctx.dryRun) res.drift.push(`${config} needs its hook trust updated`);
  if (stale.length) {
    res.needsYou.push({
      reason_code: "codex_hook_untrusted", agent: job.agent,
      action: `Codex holds an older trust decision for ${stale.map((n) => `hook:${n}`).join(", ")} in ${config}, so it will not run the updated hook; open /hooks in Codex and trust it.`,
    });
  }
}

const jsonJob = (edit: (text: string | null, job: Job) => Edit) => async (job: Job, ctx: HooksCtx, res: HooksResult) => {
  let last: Edit | undefined;
  const transform = (cur: string | null) => (last = edit(cur, job)).text;
  try {
    // A file with nothing to change is only read, so a user with no hooks never gets a git check of it.
    transform(readOrNull(job.file));
    if (last!.text !== undefined && !ctx.dryRun) await editFile(job.file, transform);
  } catch (e) {
    if (!handled(e)) throw e;
    failure(res, job, [...job.wants.keys()], `write the ${NAME} hooks`, e);
    return;
  }
  const done = last!;
  record(res, ctx, job, new Set([...job.wants.keys(), ...job.known, ...done.changes.keys()]), done.changes, done.written);
  if (job.lever.trust) await trustJob(job, ctx, res, done.doc);
};

// Pi loads each hook as an extension file agentcfg generates. It deletes or replaces one only while it is the text it wrote.
async function extensionJob(job: Job, ctx: HooksCtx, res: HooksResult) {
  const dir = job.file;
  const prefix = new RegExp(`^${escapeRe(HOOK_PREFIX)}([A-Za-z0-9_-]+)\\.js$`);
  let found: string[] = [];
  try {
    found = readdirSync(dir).flatMap((f) => prefix.exec(f)?.[1] ?? []);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  for (const name of new Set([...job.wants.keys(), ...job.known, ...found])) {
    const file = join(dir, `${HOOK_PREFIX}${name}.js`);
    const key = stateKey(job.agent, name, dir);
    const want = job.texts.get(name) ?? null;
    try {
      const cur = readOrNull(file);
      const owned = ctx.state.keys[key];
      const ours = cur !== null && owned !== undefined && sha(cur) === owned;
      if (cur === want) {
        if (!ctx.dryRun) {
          if (want === null) delete ctx.state.keys[key];
          else ctx.state.keys[key] = sha(want);
        }
        if (want !== null) res.outcomes.push({ name, agent: job.agent, file, kind: "unchanged" });
        continue;
      }
      if (cur !== null && !ours) {
        // A file the user edited, or one an earlier state no longer vouches for, is theirs to settle.
        if (want !== null || cur.startsWith(`// Written by ${NAME} for hook `)) {
          res.needsYou.push({
            reason_code: "agent_hook_failed", agent: job.agent,
            action: `${file} is not the extension ${NAME} wrote${want === null ? ", so it was not removed" : ", so it was not replaced"}; delete it, then sync again.`,
          });
          res.outcomes.push({ name, agent: job.agent, file, kind: "failed" });
        }
        continue;
      }
      const kind: HookChange = want === null ? "removed" : cur === null ? "added" : "updated";
      if (!ctx.dryRun) {
        await editFile(file, () => want);
        if (want === null) delete ctx.state.keys[key];
        else ctx.state.keys[key] = sha(want);
      }
      res.changed.push({ operation: "hook", item: `hook:${name}`, summary: SUMMARY[kind](`hook:${name}`, file) });
      res.outcomes.push({ name, agent: job.agent, file, kind });
    } catch (e) {
      if (!handled(e)) throw e;
      failure(res, { ...job, file }, [name], `write the ${NAME} hook`, e);
    }
  }
}

const JOBS: Record<Dialect["layout"], (job: Job, ctx: HooksCtx, res: HooksResult) => Promise<void>> = {
  "hooks-object": jsonJob(editHooksObject),
  "named-members": jsonJob(editNamedMembers),
  extension: extensionJob,
};

// The hook names and groups agentcfg recorded for one agent's file.
function recorded(state: State, agent: string, file: string): { names: string[]; byHash: Map<string, string> } {
  const start = `hook:${agent}:`;
  const end = `:${file}`;
  const names: string[] = [];
  const byHash = new Map<string, string>();
  for (const [key, value] of Object.entries(state.keys)) {
    if (!key.startsWith(start) || !key.endsWith(end)) continue;
    const name = key.slice(start.length, key.length - end.length);
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    names.push(name);
    try {
      for (const h of JSON.parse(value) as string[]) byHash.set(h, name);
    } catch {
      // a value that is not a hash list owns nothing
    }
  }
  return { names, byHash };
}

// Brings each agent's managed hooks in line with the policy: writes the entries for hooks in reach, and takes out the
// entries agentcfg wrote for hooks that left it, whatever agent they were for.
export async function renderManagedHooks(ctx: HooksCtx): Promise<HooksResult> {
  const res: HooksResult = { changed: [], unchanged: [], needsYou: [], outcomes: [], drift: [] };
  const platform = ctx.platform ?? process.platform;
  const hooks = Object.entries(ctx.policy.hook).map(([name, def]): Resolved => ({
    name, def, command: def.command === "node" ? ctx.launch.node : expandHookValue(def.command, ctx.library, ctx.home),
    args: def.args.map((a) => expandHookValue(a, ctx.library, ctx.home)),
  }));
  const seen = new Set<string>();
  for (const def of Object.values(ctx.registry)) {
    const lever = def.managedHooks;
    const dialect = lever && DIALECTS[lever.dialect];
    // an agent that extends another shares its files, so only the one that owns the dialect writes them
    if (!lever || !dialect || def.id !== lever.dialect) continue;
    const file = expandHome(lever.path);
    if (seen.has(file)) continue;
    seen.add(file);
    const { names, byHash } = recorded(ctx.state, def.id, file);
    const wants = new Map<string, Entry | null>();
    const texts = new Map<string, string>();
    for (const r of hooks) {
      const on = ctx.agents.includes(def.id) && explain(ctx.policy, `hook:${r.name}`, def.id, null).visible;
      const entry = on ? entryFor(dialect, def.id, r, ctx.launch, platform) : null;
      wants.set(r.name, entry);
      if (entry && dialect.layout === "extension") texts.set(r.name, piExtension({ name: r.name, ...(r.def.tools ? { tools: r.def.tools } : {}), command: r.command, args: r.args, timeout: r.def.timeout }, dialect));
    }
    await JOBS[dialect.layout]({ agent: def.id, lever, dialect, file, wants, byHash, texts, known: names }, ctx, res);
  }
  return res;
}
