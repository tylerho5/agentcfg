import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeCurrent, runClaudeMcp } from "../agents/claude.js";
import { CodexRegionError, codexMcpCodec, codexTrusted } from "../agents/codex.js";
import type { Hashes, McpFileCodec, NativeServer, Servers } from "../agents/mcpserver.js";
import { safeMessage, serverHash } from "../agents/mcpserver.js";
import { jsonMcpCodec } from "../agents/pi.js";
import { activeAgents, envDir, loadRegistry, type Env } from "../agents/registry.js";
import { checkoutAt, discoverCheckouts, expandHome, type Checkout, type Device } from "../device.js";
import { runCommand, type Runner } from "../exec.js";
import { EditConflictError, editFile, TrackedPathError } from "../fsedit.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Unchanged } from "../output.js";
import { effective } from "../policy/resolve.js";
import type { McpDef, Policy } from "../policy/types.js";
import { getSecret } from "../secrets.js";
import { saveState, type State } from "../state.js";
import { claudeConfigFile, MCP_FORMATS, mcpLocation, ownedAt, ownedLocations, setOwned, stampKey as stampOf, type FileKind } from "../surfaces.js";
import { gitPath } from "../worktrees.js";
import { applyConnectors, planConnectors, type ConnectorsAction } from "./connectors.js";
import { inside, trackedPaths, writeExclude, type ExcludeAction, type LinkScope } from "./links.js";

export { normalizeServer, serverHash, type NativeServer } from "../agents/mcpserver.js";
export type { ConnectorsAction } from "./connectors.js";

const CODECS: Record<FileKind, McpFileCodec> = { json: jsonMcpCodec, codex: codexMcpCodec };

// desired holds resolved secret values: never serialize or log an action.
export interface McpFileAction {
  kind: FileKind;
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

// hold: native changes were not captured this run, so an owned server that is now absent stays absent and owned.
export interface McpPlanOptions {
  env?: Env;
  getSecret?: (name: string) => Promise<string | null>;
  hold?: boolean;
}

export interface McpApplyOptions {
  run?: Runner;
  beforeReplace?: (path: string) => void | Promise<void>;
  hold?: boolean;
}

export interface Reconcile {
  set: string[];
  remove: string[];
  hand: string[];
  collide: string[];
  stuck: string[];
  held: string[];
  own: Hashes;
}

export function reconcile(current: Hashes, desired: Servers, owned: Hashes, fixed: string[] = [], hold = false): Reconcile {
  const r: Reconcile = { set: [], remove: [], hand: [], collide: [], stuck: [], held: [], own: {} };
  for (const n of [...new Set([...Object.keys(desired), ...Object.keys(owned)])].sort()) {
    const c = current[n];
    const h = owned[n];
    if (desired[n]) {
      const d = serverHash(desired[n]);
      if (c === d) {
        if (h !== undefined) r.own[n] = d;
      } else if (c !== undefined && fixed.includes(n)) {
        r.collide.push(n);
        if (h !== undefined) r.own[n] = h;
      } else if (c === undefined && h !== undefined && hold) {
        r.held.push(n);
        r.own[n] = h;
      } else if (c === undefined || c === h) {
        r.set.push(n);
        r.own[n] = d;
      } else if (h === undefined) r.collide.push(n);
      else {
        r.hand.push(n);
        r.own[n] = h;
      }
    } else if (c !== undefined && fixed.includes(n)) {
      r.stuck.push(n);
      r.own[n] = h!;
    } else if (c !== undefined && c === h) r.remove.push(n);
    else if (c !== undefined) {
      r.hand.push(n);
      r.own[n] = h!;
    }
  }
  return r;
}

type Located = McpFileAction | ClaudeMcpAction;
const locOf = (a: Located) => mcpLocation(a.kind, a.kind === "claude" ? a.cwd : a.file);
const stampKey = (a: Located) => stampOf(locOf(a));
const where = (a: Located) => (a.kind === "claude" ? `Claude ${a.claudeScope} scope${a.cwd ? ` in ${a.cwd}` : ""}` : a.file);

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function nativeDef(def: McpDef, kind: FileKind | "claude", secrets: Record<string, string>): NativeServer {
  const home = (s: string) => s.split("{home}").join(homedir());
  const out: NativeServer = {};
  if (kind === "claude") out.type = def.url ? "http" : "stdio";
  if (def.command) out.command = home(def.command);
  if (def.args?.length) out.args = def.args.map(home);
  if (def.url) out.url = def.url;
  const env = Object.fromEntries((def.env ?? []).filter((n) => n in secrets).map((n) => [n, secrets[n]!]));
  if (Object.keys(env).length) out.env = env;
  return out;
}

async function preview(a: Located, state: State, hold: boolean): Promise<Reconcile> {
  const owned = ownedAt(state, locOf(a));
  if (a.kind === "claude") return reconcile(await claudeCurrent(a.config, a.cwd, owned), a.desired, owned, [], hold);
  const v = CODECS[a.kind].view(await readOrNull(a.file), owned, state.hashes[stampKey(a)]);
  return reconcile(v.current, a.desired, v.owned, v.fixed, hold);
}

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
      if (!secretCache.has(n)) secretCache.set(n, await (opts.getSecret ?? getSecret)(n));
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
    action: Located;
    base: string | null;
    checkout: Checkout | null;
  }
  const targets = new Map<string, Target>();
  const target = (t: Target) => {
    const key = locOf(t.action);
    if (!targets.has(key)) targets.set(key, t);
    return targets.get(key)!;
  };
  const claudeConfig = (a: string) => claudeConfigFile(registry[a]!, env);
  const claudeAction = (agent: string, cwd: string | null, scopeId: string): ClaudeMcpAction =>
    ({ kind: "claude", claudeScope: cwd ? "local" : "user", cwd, config: claudeConfig(agent), scope: scopeId, desired: {} });
  const scopeOf = (co: Checkout | null | undefined) => (co ? `repo:${co.identity ?? co.path}` : "user");

  const place = async (agent: string, names: string[], co: Checkout | null) => {
    const def = registry[agent]!;
    const fmt = MCP_FORMATS[def.mcp.format];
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
    if (fmt.kind === "claude") {
      spots.push({ action: claudeAction(agent, co?.path ?? null, scopeOf(co)), base: co?.path ?? null, checkout: co });
    } else if (!co) {
      if (def.mcp.user) spots.push({ action: { kind: fmt.kind, file: expandHome(def.mcp.user), scope: "user", desired: {} }, base: null, checkout: null });
    } else if (def.mcp.project) {
      const bases = fmt.project === "checkout" ? [co.path] : co.worktrees;
      for (const b of bases) spots.push({ action: { kind: fmt.kind, file: join(b, def.mcp.project), scope: scopeOf(co), desired: {} }, base: b, checkout: co });
    }
    for (const s of spots) {
      const t = target(s);
      for (const n of defined) t.action.desired[n] = nativeDef(policy.mcp[n]!, fmt.kind, await secretsFor(n, policy.mcp[n]!));
    }
  };

  const userNames = Object.fromEntries(agents.map((a) => [a, effective(policy, a, null).mcp]));
  if (scope === "all") for (const a of agents) await place(a, userNames[a]!, null);
  const checkouts: Checkout[] = scope === "all" ? await discoverCheckouts(device) : [await checkoutAt(scope)];
  for (const co of checkouts) {
    for (const a of agents) {
      const user = new Set(userNames[a]);
      await place(a, effective(policy, a, co.identity).mcp.filter((n) => !user.has(n)), co);
    }
  }

  for (const loc of ownedLocations(state)) {
    if (targets.has(loc)) continue;
    const [kind, ...rest] = loc.split(":");
    const path = rest.join(":");
    const co = checkouts.find((c) => c.worktrees.some((w) => w === path || inside(w, path) || (kind === "claude" && path === `local:${c.path}`)));
    if (scope !== "all" && !co) continue;
    const base = co ? co.worktrees.find((w) => inside(w, path)) ?? co.path : null;
    if (kind === "claude") {
      const cwd = path === "user" ? null : path.slice("local:".length);
      target({ action: claudeAction("claude", cwd, cwd ? `repo:${co?.identity ?? cwd}` : "user"), base, checkout: co ?? null });
    } else {
      target({ action: { kind: kind as FileKind, file: path, scope: scopeOf(co), desired: {} }, base, checkout: co ?? null });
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
      r = await preview(a, state, !!opts.hold);
    } catch (e) {
      need(`read\0${locOf(a)}`, { reason_code: "mcp_failed", scope: a.scope, action: `Could not read ${a.kind === "claude" ? a.config : a.file} (${safeMessage(e)}); fix it, then sync again.` });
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
    for (const n of r.held) {
      plan.unchanged.push({ items: [`mcp:${n}`], reason_code: "removal_pending", reason: `mcp:${n} is missing from ${where(a)}; ${NAME} left it out until a sync can capture the removal` });
    }
    const owned = ownedAt(state, locOf(a));
    const quiet = !r.set.length && !r.remove.length && !r.hand.length && !r.collide.length && !r.stuck.length &&
      JSON.stringify(r.own) === JSON.stringify(Object.fromEntries(Object.entries(owned).sort()));
    if (quiet) {
      if (items.length) plan.unchanged.push({ items, reason_code: "in_sync", reason: `${where(a)} already matches ${NAME}.toml` });
      continue;
    }
    plan.actions.push(a);
    if (a.kind !== "claude" && t.checkout) {
      const x = excludes.get(t.checkout.path) ?? { co: t.checkout, paths: [] };
      if (items.length) x.paths.push(a.file);
      excludes.set(t.checkout.path, x);
    }
  }

  if (scope === "all") {
    const claudeAgents = agents.map((a) => registry[a]!).filter((d) => d.mcp.format === "claude");
    try {
      const c = await planConnectors(policy, claudeAgents, state, env);
      if (c.action) plan.actions.push(c.action);
      plan.unchanged.push(...c.unchanged);
    } catch (e) {
      need("read\0connectors", { reason_code: "mcp_failed", action: `Could not read Claude settings.json (${safeMessage(e)}); fix it, then sync again.` });
    }
  }

  for (const { co, paths } of excludes.values()) {
    plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees, paths });
  }
  return plan;
}

const errText = safeMessage;

export async function applyMcp(actions: McpAction[], state: State, opts: McpApplyOptions = {}): Promise<McpResult> {
  const out: McpResult = { changed: [], needsYou: [], unchanged: [] };
  const report = (a: Located, r: Reconcile, current: Hashes) => {
    for (const n of r.set) out.changed.push({ operation: n in current ? "mcp_update" : "mcp_add", item: `mcp:${n}`, summary: `Wrote mcp:${n} to ${where(a)}` });
    for (const n of r.remove) out.changed.push({ operation: "mcp_remove", item: `mcp:${n}`, summary: `Removed mcp:${n} from ${where(a)}` });
    for (const n of r.hand) {
      out.needsYou.push({ reason_code: "managed_field_changed", scope: a.scope, action: `${where(a)}: mcp:${n} changed outside ${NAME}. Choose which value to keep, then sync again.` });
    }
    for (const n of r.stuck) {
      out.needsYou.push({ reason_code: "outside_region", scope: a.scope, action: `${where(a)} defines mcp:${n} outside the ${NAME} region. Remove it there by hand.` });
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
          const r = await applyConnectors(a, state, opts);
          out.changed.push(...r.changed);
          out.needsYou.push(...r.needsYou);
        } catch (e) {
          fail(a.file, e);
        }
        continue;
      }
      const loc = locOf(a);
      const owned = ownedAt(state, loc);
      if (a.kind === "claude") {
        const current = await claudeCurrent(a.config, a.cwd, owned);
        const r = reconcile(current, a.desired, owned, [], !!opts.hold);
        const res = await runClaudeMcp(opts.run ?? runCommand, {
          scope: a.claudeScope, cwd: a.cwd, desired: a.desired, set: r.set, remove: r.remove, present: Object.keys(current),
        });
        const own = { ...r.own };
        const keep = (n: string) => {
          if (owned[n] !== undefined) own[n] = owned[n]!;
          else delete own[n];
        };
        if (res.missing) {
          [...r.set, ...r.remove].forEach(keep);
          out.needsYou.push({ reason_code: "claude_missing", scope: a.scope, action: `The claude command was not found; install Claude Code or put it on PATH, then sync again.` });
        }
        res.failed.forEach(keep);
        res.collide.forEach(keep);
        for (const n of res.failed) {
          out.needsYou.push({ reason_code: "mcp_failed", scope: a.scope, action: `claude mcp could not update ${n}; sync again, or fix it with claude mcp by hand.` });
        }
        setOwned(state, loc, own);
        report(a, { ...r, set: res.set, remove: res.remove, collide: [...r.collide, ...res.collide] }, current);
        continue;
      }

      if (blocked.some((w) => inside(w, a.file))) continue;
      const codec = CODECS[a.kind];
      try {
        let r: Reconcile | undefined;
        let current: Hashes = {};
        let blocked = false;
        let written: string | null | undefined;
        await editFile(a.file, (cur) => {
          const v = codec.view(cur, owned, state.hashes[stampKey(a)]);
          current = v.current;
          r = reconcile(v.current, a.desired, v.owned, v.fixed, !!opts.hold);
          const writes = r.set.length > 0 || r.remove.length > 0;
          blocked = (writes && !!v.edited) || (r.hand.length > 0 && !!codec.blockOnHand);
          written = blocked || !writes ? undefined : codec.write(cur, { desired: a.desired, set: r.set, remove: r.remove, own: r.own });
          return written;
        }, opts);
        if (blocked) {
          if (!r!.hand.length) {
            out.needsYou.push({ reason_code: "hand_edited", scope: a.scope, action: `${a.file} has hand edits inside the ${NAME} region (mcp). Move them out of the region or delete that part, then sync again.` });
          }
          r = { ...r!, set: [], remove: [], own: owned };
        } else if (codec.stamp && written !== undefined) {
          const st = codec.stamp(written);
          if (st === undefined) delete state.hashes[stampKey(a)];
          else state.hashes[stampKey(a)] = st;
        }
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
