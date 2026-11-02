import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { safeMessage } from "./agents/mcpserver.js";
import { loadRegistry } from "./agents/registry.js";
import { capture } from "./capture.js";
import { discoverCheckouts, listLibrary } from "./device.js";
import { scanIntake } from "./intake.js";
import { readJournal } from "./journal.js";
import { NAME, POLICY_FILE } from "./name.js";
import type { Effect, NeedsYou, Result, Unchanged } from "./output.js";
import { parsePolicy } from "./policy/parse.js";
import { inside, planLinks, type Action } from "./render/links.js";
import { planExports, type ExportState } from "./render/exports.js";
import { planMcp } from "./render/mcp.js";
import { planOverrides, type OverrideAction } from "./render/overrides.js";
import { dirtyPaths } from "./repo.js";
import { loadState, type State } from "./state.js";
import { context, countRange, git, note, pendingOwnEdits, plural, readDevice, realOr, uncommitted, type Ctx, type SyncDeps } from "./sync.js";

const STALE_SYNC_MS = 60 * 60_000;

const EXPORT_ACTIONS: Record<Exclude<ExportState, "in_sync">, (skill: string, repo: string) => string> = {
  library_ahead: (k, r) => `The library copy of ${k} is newer than the copy in ${r}; open a PR in ${r} with the export patch.`,
  edited_in_repo: (k, r) => `The copy of ${k} in ${r} was edited there; update the library from it, or open a PR in ${r} to restore it.`,
  both_changed: (k, r) => `The library and ${r} both changed ${k}; merge them by hand, then open a PR in ${r} with the result.`,
  fork_changed: (k, r) => `The copy of ${k} in ${r} has no stamp from the library history; compare it by hand before updating either side.`,
};

function pendingLink(a: Action, state: State): boolean {
  if (a.kind === "exclude") return false;
  let current: string | null = null;
  try {
    current = realpathSync(a.path);
  } catch {
    current = null;
  }
  if (a.kind === "unlink") return current !== null;
  return state.links[a.path] !== a.target || current !== realOr(a.target);
}

function pendingOverride(a: OverrideAction, state: State): boolean {
  if (a.kind === "exclude") return false;
  const keys = a.kind === "json" ? [`override:${a.file}:${a.key}`] : [`override:${a.file}:skills-config`, `override:${a.file}:skills-config-hand`];
  const owned = keys.flatMap((key) => {
    try {
      return JSON.parse(state.keys[key] ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const mine = a.kind === "json" ? owned : owned.filter((p) => a.scope.some((w) => inside(w, p)));
  return JSON.stringify([...mine].sort()) !== JSON.stringify([...new Set(a.entries)].sort());
}

export async function status(deps: SyncDeps = {}): Promise<Result> {
  const out: Result = { status: "no_change", changed: [], effect: [], unchanged: [], needsYou: [], next: [], changedText: "Nothing. Status is read-only." };
  try {
    return await inspect(context({ scope: "all", quiet: false }, deps), out);
  } catch (e) {
    out.needsYou.push({ reason_code: "status_failed", action: `Status could not finish (${safeMessage(e)}); fix it, then run ${NAME} status again.` });
    return out;
  }
}

async function inspect(ctx: Ctx, out: Result): Promise<Result> {
  const loaded = readDevice();
  if (!("device" in loaded)) {
    out.needsYou.push(loaded.missing ? { reason_code: "device_missing", action: `Set up this device: ${(loaded.result as Unchanged).reason}.` } : (loaded.result as NeedsYou));
    out.next = [`${NAME} install-device`];
    return out;
  }
  const device = loaded.device;
  const repo = device.repo;
  const drift: string[] = [];
  const pending = (item: string, agent: string, scope: string, observed: string, why: string) => {
    out.effect.push({ item, agent, scope, layer: "config", before: observed, after: observed, state: "unchanged" });
    drift.push(why);
  };

  const porcelain = await dirtyPaths(repo).then((p) => p.join("\n"), () => null);
  if (porcelain === null) out.needsYou.push({ reason_code: "repo_unreadable", action: `${repo} is not a readable git checkout; fix it, then sync again.` });
  else if (porcelain) {
    let own: string[] | null = null;
    try {
      own = await pendingOwnEdits(repo, loadState());
    } catch {
      own = null;
    }
    out.needsYou.push(own ? uncommitted(repo, own) : { reason_code: "dirty_clone", action: `Commit or move your local changes in ${repo}.` });
  }
  const ahead = await countRange(repo, ["HEAD", "--not", "--remotes"]);
  if (ahead) drift.push(`${plural(ahead, "local commit")} not pushed`);
  const syncs = readJournal().filter((e) => e.event === "sync");
  const good = syncs.filter((e) => e.before === "ok" || e.before === "ahead").at(-1);
  if (good && ctx.now().getTime() - Date.parse(good.timestamp) > STALE_SYNC_MS) {
    out.needsYou.push({ reason_code: "sync_stale", action: `The last successful sync was at ${good.timestamp}, over an hour ago; the hooks or timer may have stopped. Run ${NAME} install-device again, then ${NAME} sync.` });
  }
  const last = syncs.at(-1);
  if (last?.before === "fetch_failed") out.needsYou.push({ reason_code: "fetch_failed", action: `The last sync at ${last.timestamp} could not fetch origin for ${repo}; fix git access to origin, then sync again.` });
  else if (last && last.before !== "ok" && last.before !== "ahead") out.unchanged.push(note(`last_pull_${last.before}`, `The last sync at ${last.timestamp} did not pull (${last.before})`));

  let text: string;
  let state: State;
  try {
    text = readFileSync(join(repo, POLICY_FILE), "utf8");
    state = loadState();
  } catch (e) {
    out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${POLICY_FILE} or the ownership state (${safeMessage(e)}).` });
    return out;
  }
  const parsed = parsePolicy(text, [...listLibrary(repo).keys()]);
  if (parsed.errors.length) {
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${parsed.errors[0]!.message}); fix it, then sync again.` });
    return out;
  }
  const policy = parsed.policy;
  const registry = loadRegistry(policy, ctx.env);
  const checkouts = await discoverCheckouts(device);

  for (const c of await scanIntake(device, registry, ctx.now(), { state })) {
    if (c.kind === "adopt") for (const agent of c.agents) pending(`skill:${c.name}`, agent, "user", "harness folder", `skill:${c.name} would be adopted into the library`);
    else if (c.needsYou) out.needsYou.push(c.needsYou);
  }
  const cap = await capture(device, text, { state: structuredClone(state), env: ctx.env, checkouts, getSecret: ctx.getSecret, setSecret: async () => undefined });
  for (const ch of cap.changes) drift.push(`${ch.item} would be captured`);
  out.effect.push(...cap.effects.map((e): Effect => ({ ...e, after: e.before, state: "unchanged" })));
  out.needsYou.push(...cap.needsYou, ...cap.conflicts.map((c) => ({ reason_code: c.reason_code, agent: c.agent, scope: c.scope, action: c.action })));

  const links = await planLinks(policy, device, "all", state, ctx.env);
  out.needsYou.push(...links.needsYou);
  const skills = new Set<string>();
  for (const a of links.actions) {
    if (a.kind === "exclude") continue;
    if (a.kind === "link") skills.add(a.skill);
    if (!pendingLink(a, state)) continue;
    const agents = a.kind === "link" ? a.agents : ["all"];
    for (const agent of agents) pending(`skill:${a.skill}`, agent, a.kind === "link" ? a.scope : "user", a.kind === "link" ? "absent" : "linked", `skill:${a.skill} needs ${a.kind === "link" ? "a link" : "unlinking"} at ${a.path}`);
  }
  for (const co of checkouts) {
    const ov = await planOverrides(policy, device, co, state, ctx.env);
    out.needsYou.push(...ov.needsYou);
    for (const a of ov.actions) if (pendingOverride(a, state)) drift.push(`${a.file} needs its overrides updated`);
  }
  const exports = await planExports(policy, listLibrary(repo), checkouts);
  out.needsYou.push(...exports.needsYou);
  for (const x of exports.states) {
    if (x.state === "in_sync") continue;
    out.effect.push({ item: `skill:${x.skill}`, agent: "all", scope: x.repo, layer: "source", before: x.state, after: x.state, state: "unchanged" });
    out.needsYou.push({ reason_code: `export_${x.state}`, scope: x.repo, action: EXPORT_ACTIONS[x.state](x.skill, x.repo) });
  }
  const mcp = await planMcp(policy, device, "all", state, { env: ctx.env, getSecret: ctx.getSecret });
  out.needsYou.push(...mcp.needsYou);
  const servers = new Set(mcp.unchanged.flatMap((u) => u.items).filter((i) => i.startsWith("mcp:")));
  for (const a of mcp.actions) {
    if (a.kind === "exclude") continue;
    if (a.kind === "connectors") {
      drift.push(`${a.file} needs disableClaudeAiConnectors updated`);
      continue;
    }
    for (const n of Object.keys(a.desired)) servers.add(`mcp:${n}`);
    drift.push(`${a.kind === "claude" ? `Claude ${a.claudeScope} scope` : a.file} needs MCP servers updated`);
  }

  if (drift.length) {
    out.unchanged.push({ items: [], reason_code: "config_drift", reason: `${POLICY_FILE} requires changes that are not rendered: ${drift.slice(0, 3).join("; ")}${drift.length > 3 ? `; +${drift.length - 3} more` : ""}.` });
    out.needsYou.push({ reason_code: "config_drift", action: "Render the current policy." });
  } else {
    out.unchanged.push(note("in_sync", `Checked ${plural(skills.size, "skill")} and ${plural(servers.size, "MCP server")}. All match ${POLICY_FILE}. Live state was not checked`));
  }
  if (out.needsYou.length) out.next = [`${NAME} sync`];
  return out;
}
