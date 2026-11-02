import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import { safeMessage } from "./agents/mcpserver.js";
import { activeAgents, loadRegistry, type AgentDef, type Env } from "./agents/registry.js";
import { capture } from "./capture.js";
import { checkoutAt, configDir, discoverCheckouts, expandHome, listLibrary, loadDevice, type Checkout, type Device } from "./device.js";
import type { Runner } from "./exec.js";
import { runCommand } from "./exec.js";
import { discoverExternal } from "./external.js";
import { runGit } from "./git.js";
import { adopt, scanIntake } from "./intake.js";
import { DEVICE_FILE, NAME, POLICY_FILE } from "./name.js";
import { exitCode, renderJson, renderText, type Change, type Effect, type NeedsYou, type Result, type Unchanged } from "./output.js";
import { writeExternal } from "./policy/edit.js";
import { parsePolicy } from "./policy/parse.js";
import type { External } from "./policy/types.js";
import { commitAndPush, pull, withLock, type PullState } from "./repo.js";
import { applyLinks, inside, planLinks, type Action, type ExcludeAction } from "./render/links.js";
import { applyMcp, planMcp, type McpAction } from "./render/mcp.js";
import { applyOverrides, planOverrides, type OverrideAction } from "./render/overrides.js";
import { getSecret, setSecret } from "./secrets.js";
import { loadState, saveState, type State } from "./state.js";

export type Stage = "pull" | "intake" | "capture" | "external" | "commit" | "render" | "journal";
export type StageState = "done" | "not_run" | "failed";

export interface SyncDeps {
  run?: Runner;
  getSecret?: (name: string) => Promise<string | null>;
  setSecret?: (name: string, value: string) => Promise<unknown>;
  clock?: () => Date;
  cwd?: string;
  env?: Env;
  managedSettingsFile?: string;
}

export interface SyncOptions {
  scope: "here" | "all";
  quiet: boolean;
}

export interface SyncCounts {
  pulled_commits: number;
  adopted_skills: number;
  captured_changes: number;
  rendered_files: number;
  pushed_commits: number;
}

export interface SyncResult extends Result {
  stages: Record<Stage, StageState>;
  counts: SyncCounts;
  quiet: boolean;
}

export interface JournalEvent {
  timestamp: string;
  event: string;
  item: string;
  agent: string;
  scope: string;
  layer: string;
  before: string;
  after: string;
  reason_code: string | null;
}

export interface LogLine extends JournalEvent {
  subject?: string;
}

const STAGES: Stage[] = ["pull", "intake", "capture", "external", "commit", "render", "journal"];
const WRITABLE: PullState[] = ["ok", "ahead", "offline"];
const DEDUPED = new Set(["definition_conflict", "managed_field_changed"]);

export const journalFile = () => join(configDir(), "journal.jsonl");
const utc = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function note(reason_code: string, reason: string): Unchanged {
  return { items: [], reason_code, reason, text: reason.endsWith(".") ? reason : `${reason}.` };
}

function emptyResult(quiet: boolean): SyncResult {
  return {
    status: "no_change", changed: [], effect: [], unchanged: [], needsYou: [], next: [], quiet,
    stages: Object.fromEntries(STAGES.map((s) => [s, "not_run"])) as Record<Stage, StageState>,
    counts: { pulled_commits: 0, adopted_skills: 0, captured_changes: 0, rendered_files: 0, pushed_commits: 0 },
  };
}

function noteResult(quiet: boolean, n: Unchanged, next: string[] = []): SyncResult {
  return { ...emptyResult(quiet), changedText: "Nothing.", unchanged: [n], next };
}

export function syncOutput(r: SyncResult, json: boolean): string | null {
  if (r.quiet && exitCode(r) === 0) return null;
  return json ? renderJson(r) : renderText(r);
}

async function git(repo: string, args: string[]): Promise<string | null> {
  const r = await runGit(repo, args).catch(() => null);
  return r?.status === 0 ? r.stdout : null;
}

const countRange = async (repo: string, args: string[]) => Number((await git(repo, ["rev-list", "--count", ...args])) ?? 0);

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function canonicalExternal(e: Record<string, Readonly<External>>): string {
  return JSON.stringify(Object.keys(e).sort().map((k) => {
    const v = e[k]!;
    return [k, v.owner, [...v.agents].sort(), v.scope, [...v.provides].sort(), v.control];
  }));
}

export function mergeExternal(previous: Record<string, Readonly<External>>, found: Record<string, External>): Record<string, Readonly<External>> {
  const out: Record<string, Readonly<External>> = {};
  for (const [k, v] of Object.entries(previous)) if (!k.startsWith("connector:")) out[k] = v;
  return Object.assign(out, found);
}

function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return normalize(p);
  }
}

function readersOf(registry: Record<string, AgentDef>, agents: string[], dir: string): string[] {
  const d = realOr(dir);
  return agents.filter((a) => {
    const roots = registry[a]!.skillRoots;
    return roots.user.some((r) => realOr(expandHome(r.path)) === d) || roots.project.some((r) => d.endsWith(`${sep}${normalize(r.path)}`));
  });
}

function mcpOwner(registry: Record<string, AgentDef>, agents: string[], a: McpAction): string {
  if (a.kind === "claude" || a.kind === "connectors") return "claude";
  if (a.kind === "exclude") return "all";
  const hit = agents.find((id) => {
    const m = registry[id]!.mcp;
    if (m.format === "claude") return false;
    return (m.user && realOr(expandHome(m.user)) === realOr(a.file)) || (m.project && a.file.endsWith(`${sep}${normalize(m.project)}`));
  });
  return hit ?? "all";
}

function mcpEffect(op: string): [string, string] {
  if (op === "mcp_add") return ["absent", "enabled"];
  if (op === "mcp_remove") return ["enabled", "absent"];
  return ["outdated", "enabled"];
}

function commitMessage(device: string, changed: Change[]): string {
  const items = [...new Set(changed.filter((c) => c.operation !== "give").map((c) => `${c.operation} ${c.item}`))];
  const head = items.slice(0, 3).join(", ") + (items.length > 3 ? `, +${items.length - 3} more` : "");
  return `${NAME}: sync from ${device}${head ? `: ${head}` : ""}`;
}

interface Ctx {
  opts: SyncOptions;
  run: Runner;
  getSecret: (name: string) => Promise<string | null>;
  setSecret: (name: string, value: string) => Promise<unknown>;
  now: () => Date;
  cwd: string;
  env: Env;
  managedSettingsFile?: string;
}

function context(opts: SyncOptions, deps: SyncDeps): Ctx {
  return {
    opts, run: deps.run ?? runCommand,
    getSecret: deps.getSecret ?? ((n) => getSecret(n)),
    setSecret: deps.setSecret ?? ((n, v) => setSecret(n, v)),
    now: deps.clock ?? (() => new Date()), cwd: deps.cwd ?? process.cwd(), env: deps.env ?? process.env,
    managedSettingsFile: deps.managedSettingsFile,
  };
}

type Loaded = { device: Device } | { result: Unchanged | NeedsYou; missing: boolean };

function readDevice(): Loaded {
  try {
    return { device: loadDevice() };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { missing: true, result: note("device_missing", `${join(configDir(), DEVICE_FILE)} does not exist; ${NAME} did nothing`) };
    }
    return { missing: false, result: { reason_code: "device_invalid", action: `Fix ${join(configDir(), DEVICE_FILE)} (${safeMessage(e)}), then sync again.` } };
  }
}

async function scopeCheckouts(ctx: Ctx, device: Device, notes: Unchanged[]): Promise<{ scoped: Device; here: Checkout | null }> {
  if (ctx.opts.scope === "all") return { scoped: device, here: null };
  const here = await checkoutAt(ctx.cwd).catch(() => null);
  if (!here || here.worktrees.length === 0) {
    notes.push(note("cwd_not_repo", `${ctx.cwd} is not a git checkout; synced user scope only`));
    return { scoped: { ...device, searchRoots: [] }, here: null };
  }
  return { scoped: { ...device, searchRoots: [here.path] }, here };
}

function hereFilter(registry: Record<string, AgentDef>, agents: string[], scope: SyncOptions["scope"], here: Checkout | null) {
  if (scope === "all") return { link: () => true, mcp: () => true };
  const userDirs = new Set(agents.flatMap((a) => registry[a]!.skillRoots.user.map((r) => realOr(expandHome(r.path)))));
  const userFiles = new Set(agents.flatMap((a) => (registry[a]!.mcp.user ? [realOr(expandHome(registry[a]!.mcp.user!))] : [])));
  const inHere = (p: string) => !!here && here.worktrees.some((w) => w === p || inside(w, p));
  return {
    link: (a: Action) => a.kind !== "unlink" || inHere(a.path) || userDirs.has(realOr(dirname(a.path))),
    mcp: (a: McpAction) => {
      if (a.kind === "claude") return a.cwd === null || a.cwd === here?.path;
      if (a.kind === "connectors" || a.kind === "exclude") return true;
      return inHere(a.file) || userFiles.has(realOr(a.file));
    },
  };
}

export async function sync(opts: SyncOptions, deps: SyncDeps = {}): Promise<SyncResult> {
  const ctx = context(opts, deps);
  const loaded = readDevice();
  if (!("device" in loaded)) {
    if (loaded.missing) return noteResult(opts.quiet, loaded.result as Unchanged, [`Run ${NAME} install-device.`]);
    return { ...emptyResult(opts.quiet), changedText: "Nothing.", needsYou: [loaded.result as NeedsYou] };
  }
  try {
    const r = await withLock(() => runSync(ctx, loaded.device));
    if (r === "busy") return noteResult(opts.quiet, note("sync_busy", `Another ${NAME} sync is running; this one did nothing`));
    return r;
  } catch (e) {
    return { ...emptyResult(opts.quiet), changedText: "Nothing.", needsYou: [{ reason_code: "sync_failed", action: `${NAME} sync failed (${safeMessage(e)}); fix it, then sync again.` }] };
  }
}

async function runSync(ctx: Ctx, device: Device): Promise<SyncResult> {
  const out = emptyResult(ctx.opts.quiet);
  const notes: Unchanged[] = [];
  const captureConflicts: { item: string; scope: string }[] = [];
  const renderNeeds: NeedsYou[] = [];
  const touched = new Set<string>();
  const stage = async <T>(name: Stage, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      const v = await fn();
      if (out.stages[name] === "not_run") out.stages[name] = "done";
      return v;
    } catch (e) {
      out.stages[name] = "failed";
      out.needsYou.push({ reason_code: `${name}_failed`, action: `The ${name} step failed (${safeMessage(e)}); fix it, then sync again.` });
      return undefined;
    }
  };

  const repo = device.repo;
  const policyFile = join(repo, POLICY_FILE);
  const { scoped, here } = await scopeCheckouts(ctx, device, notes);

  const headBefore = await git(repo, ["rev-parse", "HEAD"]);
  const pulled = await stage("pull", () => pull(repo));
  const pullState = pulled?.state;
  if (pullState === "ok" || pullState === "ahead") {
    out.counts.pulled_commits = headBefore ? await countRange(repo, [`${headBefore}..HEAD`]) : 0;
  } else if (pullState) {
    out.stages.pull = pullState === "offline" ? "failed" : "not_run";
    if (pullState === "offline") notes.push(note("pull_offline", `Could not reach the remote; rendered from the local ${POLICY_FILE}`));
    if (pullState === "dirty") out.needsYou.push({ reason_code: "dirty_clone", action: `Commit or move your local changes in ${repo}; ${NAME} rendered from the local file and did not pull or push.` });
    if (pullState === "diverged") out.needsYou.push({ reason_code: "diverged_clone", action: `Reconcile the branches in ${repo}; ${NAME} rendered from the local file and did not merge or push.` });
  }
  const writable = pullState !== undefined && WRITABLE.includes(pullState);

  let text: string;
  let state: State;
  try {
    text = readFileSync(policyFile, "utf8");
    state = loadState();
  } catch (e) {
    out.needsYou.push({ reason_code: "policy_unreadable", action: `Could not read ${policyFile} or the ownership state (${safeMessage(e)}); fix it, then sync again.` });
    return finish(ctx, device, out, notes, pullState);
  }
  const libraryNames = () => [...listLibrary(repo).keys()];
  let parsed = parsePolicy(text, libraryNames());
  if (parsed.errors.length) {
    out.needsYou.push({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${parsed.errors[0]!.message}); fix it, then sync again.` });
    return finish(ctx, device, out, notes, pullState);
  }
  let policy = parsed.policy;
  const registry = loadRegistry(policy, ctx.env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  let checkouts: Checkout[] = [];
  try {
    checkouts = await discoverCheckouts(scoped);
  } catch (e) {
    out.needsYou.push({ reason_code: "discovery_failed", action: `Could not list the checkouts under ${scoped.searchRoots.join(", ")} (${safeMessage(e)}); repo scopes were skipped.` });
  }
  const now = ctx.now();

  if (writable) {
    await stage("intake", async () => {
      for (const c of await scanIntake(scoped, registry, now, { state })) {
        if (c.kind !== "adopt") {
          if (c.needsYou) out.needsYou.push(c.needsYou);
          continue;
        }
        const r = await adopt(c, repo, text, { now, state, link: { prefer: device.linkKind } });
        text = r.text;
        out.changed.push(...r.changed);
        out.needsYou.push(...r.needsYou);
        if (!r.changed.some((x) => x.operation === "adopt")) continue;
        out.counts.adopted_skills++;
        for (const agent of c.agents) {
          out.effect.push({ item: `skill:${c.name}`, agent, scope: "user", layer: "source", before: "harness folder", after: "library link", state: "applied" });
        }
      }
    });

    await stage("capture", async () => {
      const cap = await capture(scoped, text, { state, env: ctx.env, checkouts, getSecret: ctx.getSecret, setSecret: ctx.setSecret });
      saveState(state);
      out.needsYou.push(...cap.needsYou);
      for (const c of cap.conflicts) {
        captureConflicts.push({ item: c.item, scope: c.scope });
        out.needsYou.push({ reason_code: c.reason_code, agent: c.agent, scope: c.scope, action: c.action });
      }
      if (cap.refused) return;
      if (cap.text !== text) writeAtomic(policyFile, cap.text);
      text = cap.text;
      out.changed.push(...cap.changes);
      out.effect.push(...cap.effects);
      out.counts.captured_changes = cap.changes.length;
    });

    await stage("external", async () => {
      const current = parsePolicy(text, libraryNames());
      if (current.errors.length) return;
      const previous = current.policy.external;
      const found = await discoverExternal(scoped, { env: ctx.env, run: ctx.run, checkouts, previous, managedSettingsFile: ctx.managedSettingsFile });
      const merged = mergeExternal(previous, found);
      if (canonicalExternal(merged) === canonicalExternal(previous)) return;
      text = writeExternal(text, merged);
      writeAtomic(policyFile, text);
    });

    parsed = parsePolicy(text, libraryNames());
    if (parsed.errors.length) {
      out.stages.commit = "failed";
      out.needsYou.push({ reason_code: "policy_invalid", action: `${NAME} edits left ${POLICY_FILE} invalid (${parsed.errors[0]!.message}); nothing was committed. Fix the file, then sync again.` });
    } else {
      policy = parsed.policy;
      await stage("commit", () => commitStage(ctx, device, out, notes, pullState!));
    }
  } else {
    for (const s of ["intake", "capture", "external", "commit"] as Stage[]) out.stages[s] = "not_run";
  }

  out.stages.render = "done";
  const keep = hereFilter(registry, agents, ctx.opts.scope, here);
  const unit = async (agent: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      out.stages.render = "failed";
      renderNeeds.push({ reason_code: "render_failed", agent, action: `Rendering for ${agent} failed (${safeMessage(e)}); its last good state was kept. Fix it, then sync again.` });
    }
  };

  await unit("all", async () => {
    const plan = await planLinks(policy, scoped, "all", state, ctx.env);
    const actions = plan.actions.filter(keep.link);
    const before = { ...state.links };
    const res = await applyLinks(actions, state, { prefer: device.linkKind });
    renderNeeds.push(...plan.needsYou, ...res.needsYou);
    notes.push(...plan.unchanged, ...res.unchanged);
    for (const a of actions) {
      if (a.kind === "link" && state.links[a.path] === a.target && before[a.path] !== a.target) {
        touched.add(a.path);
        for (const agent of a.agents) out.effect.push({ item: `skill:${a.skill}`, agent, scope: a.scope, layer: "config", before: "absent", after: "linked", state: "applied" });
      } else if (a.kind === "unlink" && before[a.path] !== undefined && state.links[a.path] === undefined && res.changed.some((c) => c.operation === "unlink" && c.item === `skill:${a.skill}`)) {
        touched.add(a.path);
        const co = checkouts.find((c) => c.worktrees.some((w) => inside(w, a.path)));
        for (const agent of readersOf(registry, agents, dirname(a.path))) {
          out.effect.push({ item: `skill:${a.skill}`, agent, scope: co ? `repo:${co.identity ?? co.path}` : "user", layer: "config", before: "linked", after: "absent", state: "applied" });
        }
      }
    }
    out.changed.push(...res.changed);
  });

  for (const co of checkouts) {
    await unit("all", async () => {
      const plan = await planOverrides(policy, scoped, co, state, ctx.env);
      renderNeeds.push(...plan.needsYou);
      notes.push(...plan.unchanged);
      const excludes = plan.actions.filter((a): a is ExcludeAction => a.kind === "exclude");
      for (const a of plan.actions.filter((x): x is Exclude<OverrideAction, ExcludeAction> => x.kind !== "exclude")) {
        const agent = a.kind === "codex" ? "codex" : agents.find((id) => [registry[id]!.hideRepoCopy?.file, registry[id]!.pluginOverride?.file].some((f) => f && a.file.endsWith(`${sep}${normalize(f)}`))) ?? "all";
        await unit(agent, async () => {
          const res = await applyOverrides([a, ...excludes], state);
          renderNeeds.push(...res.needsYou);
          notes.push(...res.unchanged);
          out.changed.push(...res.changed);
          if (res.changed.length) touched.add(a.file);
          for (const c of res.changed) {
            const on = c.operation === "override";
            out.effect.push({ item: c.item, agent, scope: `repo:${co.identity ?? co.path}`, layer: "config", before: on ? "shown" : "hidden", after: on ? "hidden" : "shown", state: "applied" });
          }
        });
      }
    });
  }

  await unit("all", async () => {
    const plan = await planMcp(policy, scoped, "all", state, { env: ctx.env, getSecret: ctx.getSecret });
    renderNeeds.push(...plan.needsYou);
    notes.push(...plan.unchanged.filter((u) => u.reason_code !== "in_sync"));
    const actions = plan.actions.filter(keep.mcp);
    const excludes = actions.filter((a): a is ExcludeAction => a.kind === "exclude");
    for (const a of actions) {
      if (a.kind === "exclude") continue;
      const agent = mcpOwner(registry, agents, a);
      await unit(agent, async () => {
        const mine = a.kind === "connectors" ? [] : excludes.filter((x) => x.worktrees.some((w) => a.kind !== "claude" && inside(w, a.file)));
        const res = await applyMcp([a, ...mine], state, { run: ctx.run });
        renderNeeds.push(...res.needsYou);
        notes.push(...res.unchanged);
        out.changed.push(...res.changed);
        if (res.changed.length) touched.add(a.kind === "claude" ? `claude:${a.cwd ?? "user"}` : a.file);
        const scope = a.kind === "connectors" ? "user" : a.scope;
        for (const c of res.changed) {
          const [before, after] = a.kind === "connectors" ? (c.operation === "connectors_off" ? ["on", "off"] : ["off", "on"]) : mcpEffect(c.operation);
          out.effect.push({ item: c.item, agent, scope, layer: "config", before, after, state: "applied" });
          if (agent === "pi" && scope.startsWith("repo:") && c.operation === "mcp_add" && a.kind !== "connectors" && a.kind !== "claude") {
            renderNeeds.push({ reason_code: "pi_approval", agent: "pi", scope, action: `Pi asks once before it starts ${c.item} from ${a.file}; approve it once in Pi in that repo.` });
          }
        }
      });
    }
  });

  const conflicted = (n: NeedsYou) =>
    DEDUPED.has(n.reason_code) && captureConflicts.some((c) => c.scope === n.scope && n.action.includes(c.item));
  out.needsYou.push(...renderNeeds.filter((n) => !conflicted(n)));
  out.counts.rendered_files = touched.size;
  return finish(ctx, device, out, notes, pullState);
}

async function commitStage(ctx: Ctx, device: Device, out: SyncResult, notes: Unchanged[], pullState: PullState) {
  const repo = device.repo;
  const paths = [POLICY_FILE, ...new Set([...listLibrary(repo).values()].map((d) => relative(repo, d).split(sep)[0]!))];
  const dirty = !!(await git(repo, ["status", "--porcelain", "--", ...paths]));
  const ahead = await countRange(repo, ["HEAD", "--not", "--remotes"]);
  if (!dirty && ahead === 0) return;
  const res = await commitAndPush(repo, commitMessage(device.device, out.changed), paths);
  out.commit = res.commit;
  out.pushed = res.pushed;
  if (res.pushed) {
    out.counts.pushed_commits = ahead + (dirty ? 1 : 0);
    return;
  }
  out.stages.commit = "failed";
  const short = res.commit.slice(0, 7);
  appendJournal([{ timestamp: utc(ctx.now()), event: "push_rejected", item: "library", agent: "all", scope: `device:${device.device}`, layer: "git", before: `local:${short}`, after: `local:${short}`, reason_code: pullState === "offline" ? "offline" : "push_rejected" }]);
  if (pullState === "offline") notes.push(note("push_pending", `Commit ${short} waits for the remote; the next sync pushes it`));
  else out.needsYou.push({ reason_code: "push_rejected", action: `The remote did not accept ${short} (${res.reason ?? "unknown reason"}); fetch and reconcile ${repo}, then sync again.` });
}

function appendJournal(events: JournalEvent[]) {
  if (!events.length) return;
  mkdirSync(configDir(), { recursive: true });
  appendFileSync(journalFile(), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function changedLine(out: SyncResult): string {
  const s = out.stages;
  const c = out.counts;
  const part = (stage: Stage, done: string, label: string) => (s[stage] === "not_run" ? `${label} not run` : done);
  const push = out.commit && out.pushed === false
    ? `Created local commit ${out.commit.slice(0, 7)}. Push failed`
    : part("commit", `Pushed ${plural(c.pushed_commits, "commit")}`, "Push");
  return [
    part("pull", `Pulled ${plural(c.pulled_commits, "commit")}`, "Pull").replace(/^Pulled .*/, (x) => (s.pull === "failed" ? "Pull failed" : x)),
    part("intake", `Adopted ${plural(c.adopted_skills, "skill")}`, "Intake"),
    part("capture", `Captured ${plural(c.captured_changes, "change")}`, "Capture"),
    part("render", `Rendered ${plural(c.rendered_files, "file")}`, "Render"),
    push,
  ].join(". ") + ".";
}

async function finish(ctx: Ctx, device: Device, out: SyncResult, notes: Unchanged[], pullState: PullState | undefined): Promise<SyncResult> {
  const head = await git(device.repo, ["rev-parse", "--short", "HEAD"]);
  const ts = utc(ctx.now());
  try {
    appendJournal([
      ...out.effect.map((e): JournalEvent => ({
        timestamp: ts, event: e.layer === "policy" ? "captured" : "applied", item: e.item, agent: e.agent, scope: e.scope,
        layer: e.layer, before: e.before, after: e.after, reason_code: null,
      })),
      { timestamp: ts, event: "sync", item: "library", agent: "all", scope: `device:${device.device}`, layer: "git", before: pullState ?? "not_run", after: head ?? "", reason_code: null },
    ]);
    out.stages.journal = "done";
  } catch (e) {
    out.stages.journal = "failed";
    notes.push(note("journal_failed", `Could not write ${journalFile()} (${safeMessage(e)})`));
  }
  out.status = out.changed.length ? "applied" : "no_change";
  out.changedText = changedLine(out);
  out.unchanged = notes.length ? notes : [note("in_sync", `All checked configs match ${POLICY_FILE}`)];
  if (out.needsYou.length) out.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
  return out;
}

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
  const key = a.kind === "json" ? `override:${a.file}:${a.key}` : `override:${a.file}:skills-config`;
  let owned: string[] = [];
  try {
    owned = JSON.parse(state.keys[key] ?? "[]") as string[];
  } catch {
    owned = [];
  }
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

  const porcelain = await git(repo, ["status", "--porcelain"]);
  if (porcelain === null) out.needsYou.push({ reason_code: "repo_unreadable", action: `${repo} is not a readable git checkout; fix it, then sync again.` });
  else if (porcelain) out.needsYou.push({ reason_code: "dirty_clone", action: `Commit or move your local changes in ${repo}.` });
  const ahead = await countRange(repo, ["HEAD", "--not", "--remotes"]);
  if (ahead) drift.push(`${plural(ahead, "local commit")} not pushed`);
  const last = readJournal().filter((e) => e.event === "sync").at(-1);
  if (last && last.before !== "ok" && last.before !== "ahead") out.unchanged.push(note(`last_pull_${last.before}`, `The last sync at ${last.timestamp} did not pull (${last.before})`));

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

function readJournal(): JournalEvent[] {
  let raw = "";
  try {
    raw = readFileSync(journalFile(), "utf8");
  } catch {
    return [];
  }
  const out: JournalEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JournalEvent);
    } catch {
      // a torn line from an interrupted append
    }
  }
  return out;
}

export async function log(opts: { since?: Date }, _deps: SyncDeps = {}): Promise<LogLine[]> {
  const since = opts.since ? utc(opts.since) : "";
  const lines: LogLine[] = readJournal().filter((e) => e.event !== "sync" && e.timestamp >= since);
  const loaded = readDevice();
  if ("device" in loaded) {
    const args = ["log", "--format=%cI%x09%h%x09%s", ...(opts.since ? [`--since=${opts.since.toISOString()}`] : []), "--", POLICY_FILE];
    for (const row of ((await git(loaded.device.repo, args)) ?? "").split("\n")) {
      const [time, sha, ...subject] = row.split("\t");
      if (!time || !sha) continue;
      lines.push({
        timestamp: utc(new Date(time)), event: "commit", item: POLICY_FILE, agent: "all", scope: "everywhere",
        layer: "policy", before: "", after: sha, reason_code: null, subject: subject.join("\t"),
      });
    }
  }
  return lines.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}

export function formatLogLine(l: LogLine): string {
  if (l.event === "commit") return `${l.timestamp} commit ${l.after} ${l.subject ?? ""}`.trimEnd();
  return `${l.timestamp} ${l.event} ${l.item} | ${l.agent} x ${l.scope} | ${l.layer} | ${l.before} -> ${l.after}${l.reason_code ? ` | ${l.reason_code}` : ""}`;
}

export function logResult(): Result {
  return {
    status: "no_change", changed: [], effect: [], unchanged: [note("log", "Current state. The log records earlier changes")], needsYou: [], next: [],
    changedText: "Nothing. Log is read-only.", effectNote: "None. This command reads history.",
  };
}
