import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { configDir, listLibrary } from "./device.js";
import { externalUnion, readInventories } from "./inventory.js";
import { failure, GitError, runGit, type GitOptions, type GitResult } from "./git.js";
import { mergeExclude } from "./gitexclude.js";
import { NAME, POLICY_FILE } from "./name.js";
import { addRule, defineItem, removeRule, ruleId, setExport, upsertTarget, writeSource } from "./policy/edit.js";
import { parsePolicy } from "./policy/parse.js";
import type { External, McpDef, Policy, Rule, SkillSettings, SourceFields, Target } from "./policy/types.js";
import { sourceSkillNames, type PinMove } from "./sources/catalog.js";
import { redactUrl } from "./redact.js";

export type PullState = "ok" | "dirty" | "ahead" | "diverged" | "offline" | "fetch_failed";
export interface PullResult {
  state: PullState;
  detail?: string;
}
export interface PushResult {
  commit: string;
  pushed: boolean;
  reason?: string;
}

const FETCH_TIMEOUT_MS = 15_000;
const PUSH_TIMEOUT_MS = 30_000;

async function must(repo: string, args: string[], opts?: GitOptions): Promise<GitResult> {
  const r = await runGit(repo, args, opts);
  if (r.status !== 0) throw failure(args, r);
  return r;
}

async function upstreamRef(repo: string): Promise<string | null> {
  const up = await runGit(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (up.status === 0) return up.stdout;
  const branch = (await must(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout;
  const guess = `origin/${branch}`;
  return (await runGit(repo, ["rev-parse", "--verify", "-q", guess])).status === 0 ? guess : null;
}

async function counts(repo: string, ref: string): Promise<{ ahead: number; behind: number }> {
  const out = (await must(repo, ["rev-list", "--left-right", "--count", `HEAD...${ref}`])).stdout;
  const [ahead, behind] = out.split(/\s+/).map(Number);
  return { ahead: ahead ?? 0, behind: behind ?? 0 };
}

export const IGNORED = [".DS_Store", "__pycache__/", "*.pyc", ".venv/", "venv/", "node_modules/", ".env"];

const DROPPED_DIRS = new Set(["__pycache__", ".venv", "venv", "node_modules"]);

export const isDropping = (rel: string) => {
  const segs = rel.split("/");
  const base = segs.at(-1)!;
  return base === ".DS_Store" || base.endsWith(".pyc") || base === ".env" || segs.some((s) => DROPPED_DIRS.has(s));
};

// Paths git would report as changed or untracked, without Finder and Python droppings.
export async function dirtyPaths(repo: string, ...pathspec: string[]): Promise<string[]> {
  const raw = (await must(repo, ["status", "--porcelain=v2", "-z", "-uall", ...(pathspec.length ? ["--", ...pathspec] : [])])).stdout;
  const out: string[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const f = parts[i]!.split(" ");
    if (f[0] === "?" || f[0] === "!") out.push(parts[i]!.slice(2));
    else if (f[0] === "1") out.push(f.slice(8).join(" "));
    else if (f[0] === "2") out.push(f.slice(9).join(" ")), i++;
    else if (f[0] === "u") out.push(f.slice(10).join(" "));
  }
  return out.filter((p) => !isDropping(p));
}

// Merges the managed ignore block into the policy repo's .gitignore; true when the file changed.
export function ensureIgnore(repo: string): boolean {
  const file = join(repo, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const next = mergeExclude(current, IGNORED, NAME);
  if (next === current) return false;
  writeFileSync(file, next);
  return true;
}

export async function pull(repo: string, opts: GitOptions = {}): Promise<PullResult> {
  if ((await dirtyPaths(repo)).length) return { state: "dirty" };

  const fetchFailed = (detail: string): PullResult => ({ state: classifyRemote(detail) === "offline" ? "offline" : "fetch_failed", detail });
  try {
    const fetch = await runGit(repo, ["fetch", "origin"], { timeoutMs: FETCH_TIMEOUT_MS, ...opts });
    if (fetch.status !== 0) return fetchFailed(fetch.stderr.trim() || `fetch exited ${fetch.status}`);
  } catch (e) {
    if (e instanceof GitError) return fetchFailed(e.message);
    throw e;
  }

  const ref = await upstreamRef(repo);
  if (!ref) return { state: "ahead" };
  const { ahead, behind } = await counts(repo, ref);
  if (ahead && behind) return (await rebaseOwnCommits(repo, ref)) ? { state: "ahead" } : { state: "diverged" };
  if (behind) {
    const merge = await runGit(repo, ["merge", "--ff-only", ref]);
    if (merge.status !== 0) return { state: "diverged", detail: merge.stderr.trim() };
    return { state: "ok" };
  }
  return { state: ahead ? "ahead" : "ok" };
}

export const OWN_COMMIT_PREFIX = `${NAME}: `;

// A pin move a sync made to follow a ref, carried as a commit trailer so replay can tell it from a deliberate pin change.
export type FollowMove = Pick<PinMove, "alias" | "from" | "to">;
const FOLLOW_TRAILER = "Agentcfg-Follow";
const FOLLOW_LINE = new RegExp(`^${FOLLOW_TRAILER}: ([a-z0-9][a-z0-9-]*) ([0-9a-f]{40}) ([0-9a-f]{40})$`, "gm");

export const withMoves = (message: string, moves: FollowMove[]): string =>
  moves.length ? `${message}\n\n${moves.map((m) => `${FOLLOW_TRAILER}: ${m.alias} ${m.from} ${m.to}`).join("\n")}` : message;

// Chains a source's moves (a to b, then b to c) into one, so the record matches the net pin change.
export function mergeMoves(moves: FollowMove[], next: FollowMove[]): FollowMove[] {
  const out = [...moves];
  for (const m of next) {
    const at = out.findIndex((e) => e.alias === m.alias);
    if (at < 0) out.push(m);
    else out[at] = out[at]!.to === m.from ? { alias: m.alias, from: out[at]!.from, to: m.to } : m;
  }
  return out;
}

interface LocalCommit {
  sha: string;
  subject: string;
  moves: FollowMove[];
}

async function localCommits(repo: string, ref: string): Promise<LocalCommit[]> {
  const log = (await must(repo, ["log", "--no-show-signature", "--reverse", "--format=%x00%H%n%B", `${ref}..HEAD`])).stdout;
  return log.split("\0").filter(Boolean).map((entry) => {
    const [sha = "", subject = "", ...body] = entry.split("\n");
    const moves = [...body.join("\n").matchAll(FOLLOW_LINE)].map(([, alias, from, to]) => ({ alias: alias!, from: from!, to: to! }));
    return { sha, subject, moves };
  });
}

// Rebases the local-only commits onto ref when every one of them is a commit agentcfg made. A commit
// carrying a follow move is replayed instead, because git would land its pin line wherever it merges cleanly.
async function rebaseOwnCommits(repo: string, ref: string): Promise<boolean> {
  const commits = await localCommits(repo, ref);
  if (!commits.every((c) => c.subject.startsWith(OWN_COMMIT_PREFIX))) return false;
  if (!commits.some((c) => c.moves.length)) {
    const r = await runGit(repo, ["rebase", "-q", ref]);
    if (r.status === 0) return true;
    await runGit(repo, ["rebase", "--abort"]).catch(() => undefined);
  }
  return replayOwnCommits(repo, ref);
}

// R41/R45: agentcfg's own commits replay their policy edits on the remote file instead of parking the device.
type ReplayOp =
  | { kind: "rule"; rule: Rule }
  | { kind: "unrule"; id: string }
  | { kind: "rule_items"; rule: Rule; added: string[]; removed: string[]; matchGroup: boolean; oldId: string }
  | { kind: "target"; name: string; target: Target }
  | { kind: "mcp"; name: string; def: McpDef }
  | { kind: "skill"; name: string; def: SkillSettings }
  | { kind: "bundle"; name: string; items: string[] }
  | { kind: "export"; repo: string; skills: Record<string, string> }
  | { kind: "source"; alias: string; def: SourceFields | null }
  | { kind: "source_fields"; alias: string; set: Partial<SourceFields>; def: SourceFields }
  | { kind: "follow"; move: FollowMove };

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;
const canon = (v: unknown) => JSON.stringify(sortKeys(v));
const ruleKey = (r: Rule) => canon({ verb: r.verb, items: [...r.items].sort(), to: r.to });

const ruleGroup = (r: Rule) => canon({ verb: r.verb, to: r.to });

function opsBetween(before: Policy, after: Policy, moves: FollowMove[]): ReplayOp[] {
  const ops: ReplayOp[] = [];
  const idOf = (r: Rule) => r.id ?? ruleId(r);
  const beforeIds = new Map(before.rules.map((r) => [idOf(r), r]));
  const matched = new Set<string>();
  const itemOps = (old: Rule, r: Rule, id: string) =>
    ops.push({ kind: "rule_items", rule: { ...r, id }, added: r.items.filter((i) => !old.items.includes(i)), removed: old.items.filter((i) => !r.items.includes(i)), matchGroup: !old.id, oldId: idOf(old) });
  for (const r of after.rules) {
    const id = idOf(r);
    const old = beforeIds.get(id);
    if (!old) continue;
    matched.add(id);
    if (ruleKey(old) === ruleKey(r)) continue;
    if (old.verb !== r.verb || canon(old.to) !== canon(r.to)) throw new Error("cannot replay a changed rule target");
    itemOps(old, r, id);
  }
  // A rule with no explicit id is addressed by a content-derived id, so editing its items changes
  // its id and reads as a removal plus an addition. A revoke does exactly that: it removes the rule
  // and re-adds the remainder with a fresh explicit id (src/commands/items.ts). Pair the two when the
  // verb and target leave no other candidate, so the edit composes with the remote's items instead
  // of replacing the rule. A rule that carries an explicit id is matched by it and never paired.
  const unpairedBefore = before.rules.filter((r) => !matched.has(idOf(r)));
  const unpairedAfter = after.rules.filter((r) => !matched.has(idOf(r)));
  const paired = new Set<Rule>();
  for (const old of unpairedBefore) {
    if (old.id) continue;
    const group = ruleGroup(old);
    const olds = unpairedBefore.filter((r) => !r.id && ruleGroup(r) === group);
    const news = unpairedAfter.filter((r) => ruleGroup(r) === group);
    if (olds.length !== 1 || news.length !== 1) continue;
    paired.add(old).add(news[0]!);
    itemOps(old, news[0]!, idOf(news[0]!));
  }
  for (const r of unpairedAfter) if (!paired.has(r)) ops.push({ kind: "rule", rule: r });
  for (const r of unpairedBefore) {
    if (paired.has(r)) continue;
    if (r.id) ops.push({ kind: "unrule", id: r.id });
    else itemOps(r, { ...r, items: [] }, idOf(r));
  }
  for (const [name, target] of Object.entries(after.targets)) {
    if (canon(before.targets[name]) !== canon(target)) ops.push({ kind: "target", name, target });
  }
  for (const [name, def] of Object.entries(after.mcp)) {
    if (canon(before.mcp[name]) !== canon(def)) ops.push({ kind: "mcp", name, def });
  }
  for (const [name, def] of Object.entries(after.skills)) {
    if (canon(before.skills[name]) !== canon(def)) ops.push({ kind: "skill", name, def });
  }
  for (const [name, items] of Object.entries(after.bundles)) {
    if (canon(before.bundles[name]) !== canon(items)) ops.push({ kind: "bundle", name, items });
  }
  const fields = (d: Policy["sources"][string] | undefined): SourceFields | null => {
    if (!d) return null;
    const { skills: _skills, ...rest } = d;
    return rest;
  };
  for (const alias of new Set([...Object.keys(before.sources), ...Object.keys(after.sources)])) {
    const was = fields(before.sources[alias]);
    const now = fields(after.sources[alias]);
    if (canon(was) === canon(now)) continue;
    if (!was || !now) {
      ops.push({ kind: "source", alias, def: now });
      continue;
    }
    const changed = (Object.keys({ ...was, ...now }) as (keyof SourceFields)[]).filter((k) => canon(was[k]) !== canon(now[k]));
    const move = moves.find((m) => m.alias === alias && m.from === was.pin && m.to === now.pin);
    // source update sets pin and follow together, so a deliberate change to either replays both.
    const deliberate = changed.includes("follow") || (changed.includes("pin") && !move);
    if (move && !deliberate) ops.push({ kind: "follow", move });
    const keys = [...changed.filter((k) => k !== "pin" && k !== "follow"), ...(deliberate ? (["pin", "follow"] as const) : [])];
    if (keys.length) ops.push({ kind: "source_fields", alias, set: Object.fromEntries(keys.map((k) => [k, now[k]])), def: now });
  }
  for (const [repo, skills] of Object.entries(after.exports)) {
    const was = before.exports[repo] ?? {};
    const changed = Object.fromEntries(Object.entries(skills).filter(([k, v]) => was[k] !== v));
    if (Object.keys(changed).length) ops.push({ kind: "export", repo, skills: changed });
  }
  return ops;
}

function applyOp(
  text: string, op: ReplayOp, library: string[], external: Record<string, Readonly<External>>, ruleAliases: Map<string, string>, kept: FollowMove[],
): string {
  const parse = (t: string) => parsePolicy(t, library, sourceSkillNames(t), external);
  const sourceAt = (alias: string): SourceFields | undefined => {
    const def = parse(text).policy.sources[alias];
    if (!def) return undefined;
    const { skills: _skills, ...rest } = def;
    return rest;
  };
  switch (op.kind) {
    case "rule": return addRule(text, op.rule).text;
    case "unrule": {
      const id = ruleAliases.get(op.id) ?? op.id;
      return parse(text).policy.rules.some((r) => (r.id ?? ruleId(r)) === id) ? removeRule(text, id) : text;
    }
    case "rule_items": {
      const rules = parse(text).policy.rules;
      const idOf = (r: Rule) => r.id ?? ruleId(r);
      const same = rules.filter((r) => r.verb === op.rule.verb && canon(r.to) === canon(op.rule.to));
      const id = ruleAliases.get(op.rule.id!) ?? op.rule.id;
      const current = rules.find((r) => idOf(r) === id) ?? (op.matchGroup ? rules.find((r) => idOf(r) === op.oldId) : undefined) ?? (op.matchGroup && same.length === 1 ? same[0] : undefined);
      // Several rules with this verb and target leave no way to tell which one the edit belongs to.
      // Refusing parks the device with a reported conflict instead of dropping the revocation.
      if (!current && op.matchGroup && same.length > 1) throw new Error(`cannot place an item edit: ${same.length} rules share its verb and target`);
      if (!current && !op.added.length) return text;
      const items = [...new Set([...current?.items.filter((i) => !op.removed.includes(i)) ?? [], ...op.added])];
      const base = current ? removeRule(text, idOf(current)) : text;
      const resultId = current?.id ?? op.rule.id!;
      if (op.matchGroup && items.length) ruleAliases.set(op.rule.id!, resultId);
      return items.length ? addRule(base, { ...op.rule, id: resultId, items }).text : base;
    }
    case "target": return upsertTarget(text, op.name, op.target);
    case "mcp": return defineItem(text, `mcp:${op.name}`, op.def);
    case "skill": return defineItem(text, `skill:${op.name}`, op.def);
    case "bundle": return defineItem(text, `bundle:${op.name}`, op.items);
    case "export": return setExport(text, op.repo, op.skills);
    case "source": return writeSource(text, op.alias, op.def);
    case "source_fields": {
      const current = sourceAt(op.alias);
      return writeSource(text, op.alias, current ? { ...current, ...op.set } : op.def);
    }
    // A follow move lands only where the remote still follows from the same pin; elsewhere the remote's pin
    // stands and the next sync recomputes the move from the remote's follow.
    case "follow": {
      const current = sourceAt(op.move.alias);
      if (!current?.follow || current.pin !== op.move.from) return text;
      kept.push(op.move);
      return writeSource(text, op.move.alias, { ...current, pin: op.move.to });
    }
  }
}

const show = async (repo: string, spec: string): Promise<string | null> => {
  const r = await runGit(repo, ["show", spec]).catch(() => null);
  return r?.status === 0 ? r.stdout : null;
};

const changedIn = async (repo: string, range: string): Promise<string[]> =>
  (await must(repo, ["diff", "--name-only", "-z", "--no-renames", range])).stdout.split("\0").filter(Boolean);

// Skill folders present at ref, so a rule naming a skill only the remote has still parses.
async function libraryAt(repo: string, ref: string): Promise<string[]> {
  const files = (await must(repo, ["ls-tree", "-r", "--name-only", ref])).stdout.split("\n").filter((p) => p.endsWith("/SKILL.md"));
  const names = files.map((p) => {
    const segs = p.split("/");
    return segs.length === 4 && segs[0] === "installed" ? segs[2]! : segs.length === 2 ? segs[0]! : null;
  }).filter((n): n is string => n !== null);
  return [...new Set(names)];
}

interface Snapshot {
  root: string;
  paths: string[];
}

function snapshot(repo: string, paths: string[]): Snapshot | null {
  const root = mkdtempSync(join(tmpdir(), `${NAME}-replay-`));
  try {
    for (const rel of paths) {
      const from = join(repo, ...rel.split("/"));
      if (!existsSync(from)) continue;
      const to = join(root, ...rel.split("/"));
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true, force: true });
    }
    return { root, paths };
  } catch {
    rmSync(root, { recursive: true, force: true });
    return null;
  }
}

// Replays the local commits' policy edits on the remote file, keeping the library folders from both sides.
async function replayOwnCommits(repo: string, ref: string): Promise<boolean> {
  const mb = (await runGit(repo, ["merge-base", "HEAD", ref])).stdout.trim();
  if (!mb) return false;
  const [local, remote] = await Promise.all([changedIn(repo, `${mb}..HEAD`), changedIn(repo, `${mb}..${ref}`)]);
  for (const p of local) {
    if (p === POLICY_FILE || !remote.includes(p)) continue;
    const [mine, theirs] = await Promise.all([show(repo, `HEAD:${p}`), show(repo, `${ref}:${p}`)]);
    if (mine !== theirs) return false;
  }
  const commits = await localCommits(repo, ref);
  if (!commits.length) return false;
  const remoteText = await show(repo, `${ref}:${POLICY_FILE}`);
  if (remoteText === null) return false;

  const library = [...new Set([...listLibrary(repo).keys(), ...(await libraryAt(repo, ref))])];
  const external = externalUnion(readInventories(repo));
  let text = remoteText;
  const ruleAliases = new Map<string, string>();
  const kept: FollowMove[] = [];
  for (const { sha: c, moves } of commits) {
    const before = (await show(repo, `${c}^:${POLICY_FILE}`)) ?? "# policy\n";
    const after = await show(repo, `${c}:${POLICY_FILE}`);
    if (after === null) return false;
    const pa = parsePolicy(after, library, sourceSkillNames(after), external);
    if (pa.errors.length) return false;
    const pb = parsePolicy(before, library, sourceSkillNames(before), external);
    if (pb.errors.length) continue;
    let ops: ReplayOp[];
    try {
      ops = opsBetween(pb.policy, pa.policy, moves);
    } catch {
      return false;
    }
    for (const op of ops) {
      try {
        text = applyOp(text, op, library, external, ruleAliases, kept);
      } catch {
        return false;
      }
      if (parsePolicy(text, library, sourceSkillNames(text), external).errors.length) return false;
    }
  }

  const snap = snapshot(repo, local.filter((p) => p !== POLICY_FILE));
  if (!snap) return false;
  const original = (await must(repo, ["rev-parse", "HEAD"])).stdout;
  const backup = `${NAME}-replay-backup-${randomBytes(6).toString("hex")}`;
  let checkpoint = false;
  let settled = false;
  try {
    await must(repo, ["tag", backup, original]);
    checkpoint = true;
    await must(repo, ["reset", "--hard", "-q", ref]);
    for (const rel of snap.paths) {
      const from = join(snap.root, ...rel.split("/"));
      const to = join(repo, ...rel.split("/"));
      rmSync(to, { recursive: true, force: true });
      if (!existsSync(from)) continue;
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true, force: true });
    }
    writeFileSync(join(repo, POLICY_FILE), text);
    await must(repo, ["add", "-A"]);
    if ((await runGit(repo, ["diff", "--cached", "--quiet"])).status !== 0) {
      const message = withMoves(`${OWN_COMMIT_PREFIX}sync: replay local commits onto the remote`, mergeMoves([], kept));
      await must(repo, ["-c", "user.useConfigOnly=true", "commit", "-q", "-m", message]);
    }
    settled = true;
    return true;
  } catch {
    if (checkpoint) settled = (await runGit(repo, ["reset", "--hard", "-q", backup]).catch(() => null))?.status === 0;
    return false;
  } finally {
    rmSync(snap.root, { recursive: true, force: true });
    if (checkpoint && settled) {
      const listed = (await runGit(repo, ["tag", "-l", `${NAME}-replay-backup-*`]).catch(() => null))?.stdout.split("\n").filter(Boolean) ?? [];
      await runGit(repo, ["tag", "-d", ...new Set([backup, ...listed])]).catch(() => undefined);
    }
  }
}

const REJECTED = /rejected|non-fast-forward|fetch first|cannot lock ref|failed to update ref/i;

export type RemoteFailure = "non_fast_forward" | "push_rejected" | "push_auth" | "offline";

const NON_FF = /non-fast-forward|fetch first|rebase (conflict|failed)/i;
const REFUSED_REF = /\[(remote )?rejected\]|declined/i;
const NOT_FOUND = /repository not found/i;
const AUTH_HINT = /permission denied|permission to .* denied|host key verification failed|authentication failed|could not read username|invalid username or password|publickey|\b40[13]\b/i;
const NETWORK = /could not resolve (host|hostname)|failed to connect to|couldn't connect to server|connection refused|connection reset|timed out|network is (unreachable|down)|host is down|no route to host/i;

export function classifyRemote(reason = ""): RemoteFailure {
  if (NON_FF.test(reason)) return "non_fast_forward";
  if (REFUSED_REF.test(reason)) return "push_rejected";
  if (NOT_FOUND.test(reason)) return "push_rejected";
  if (AUTH_HINT.test(reason)) return "push_auth";
  if (NETWORK.test(reason)) return "offline";
  return "push_rejected";
}

export function remoteReasonLine(reason = ""): string {
  const lines = reason.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /\[(remote )?rejected\]/i.test(l)) ?? lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? "unknown reason";
  // git quotes the whole remote URL, and a query or fragment can carry a credential.
  return redactUrl(line.replace(/^(!\s*|fatal:\s*|error:\s*)/i, ""));
}

export function pushFailureAction(kind: Exclude<RemoteFailure, "offline">, short: string, reason: string | undefined, repo: string, retry: string): { reason_code: string; action: string } {
  const why = remoteReasonLine(reason);
  if (kind === "push_auth") return { reason_code: "push_auth", action: `The remote refused the credentials for ${short} (${why}); fix git access to origin, then ${retry}.` };
  return { reason_code: "push_rejected", action: `The remote did not accept ${short} (${why}); fetch the remote and reconcile ${repo}, then ${retry}.` };
}

export function fetchFailureAction(reason: string | undefined, repo: string, retry: string): { reason_code: string; action: string } {
  const why = remoteReasonLine(reason);
  if (classifyRemote(reason) === "push_auth") return { reason_code: "fetch_failed", action: `The remote refused the credentials for ${repo} (${why}); fix git access to origin, then ${retry}.` };
  return { reason_code: "fetch_failed", action: `Could not fetch origin for ${repo} (${why}); check the origin URL and access, then ${retry}.` };
}

async function head(repo: string): Promise<string> {
  return (await must(repo, ["rev-parse", "HEAD"])).stdout;
}

async function push(repo: string): Promise<GitResult> {
  const hasUpstream = (await runGit(repo, ["rev-parse", "--abbrev-ref", "@{u}"])).status === 0;
  const args = hasUpstream ? ["push"] : ["push", "-u", "origin", "HEAD"];
  return runGit(repo, args, { timeoutMs: PUSH_TIMEOUT_MS });
}

// R41: only a clone whose local-only commits are all agentcfg's own may be rebased or replayed.
// null means the local-only commits cannot be named (no upstream), so the rebase is left to fail on its own.
async function localCommitsAreOwn(repo: string): Promise<boolean | null> {
  const ref = await upstreamRef(repo);
  if (!ref) return null;
  const r = await runGit(repo, ["log", "--format=%s", `${ref}..HEAD`]);
  if (r.status !== 0) return null;
  return r.stdout.split("\n").filter(Boolean).every((s) => s.startsWith(OWN_COMMIT_PREFIX));
}

async function pushWithRetry(repo: string): Promise<{ pushed: boolean; reason?: string }> {
  try {
    let r = await push(repo);
    if (r.status === 0) return { pushed: true };
    if (!REJECTED.test(r.stderr)) return { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}` };

    if ((await localCommitsAreOwn(repo)) === false) {
      return { pushed: false, reason: `${remoteReasonLine(r.stderr)}; local commits are not agentcfg's own, so they were not rebased` };
    }

    const up = await upstreamRef(repo);
    if (up && (await localCommits(repo, up)).some((c) => c.moves.length)) {
      const fetched = await runGit(repo, ["fetch", "origin"], { timeoutMs: FETCH_TIMEOUT_MS });
      if (fetched.status !== 0) return { pushed: false, reason: fetched.stderr.trim() || `fetch exited ${fetched.status}` };
      if (!(await replayOwnCommits(repo, up))) return { pushed: false, reason: "rebase conflict while retrying push: the local commits could not be replayed onto the remote" };
      r = await push(repo);
      return r.status === 0 ? { pushed: true } : { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}` };
    }
    const rebase = await runGit(repo, ["pull", "--rebase", "--autostash"], { timeoutMs: FETCH_TIMEOUT_MS });
    if (rebase.status !== 0) {
      const gitDir = (await runGit(repo, ["rev-parse", "--git-path", "rebase-merge"])).stdout;
      const applyDir = (await runGit(repo, ["rev-parse", "--git-path", "rebase-apply"])).stdout;
      const inRebase = [gitDir, applyDir].some((p) => existsSync(isAbsolute(p) ? p : join(repo, p)));
      await runGit(repo, ["rebase", "--abort"]).catch(() => undefined);
      if (up && (await replayOwnCommits(repo, up))) {
        r = await push(repo);
        if (r.status === 0) return { pushed: true };
        return { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}` };
      }
      const why = rebase.stderr.trim().split("\n").pop() ?? "";
      return { pushed: false, reason: inRebase ? `rebase conflict while retrying push: ${why}` : `rebase failed: ${why}` };
    }
    r = await push(repo);
    if (r.status === 0) return { pushed: true };
    return { pushed: false, reason: r.stderr.trim() || `push exited ${r.status}` };
  } catch (e) {
    if (e instanceof GitError) return { pushed: false, reason: e.message };
    throw e;
  }
}

export async function commitAndPush(repo: string, message: string, paths?: string[]): Promise<PushResult> {
  await must(repo, paths?.length ? ["add", "-A", "--", ...paths] : ["add", "-A"]);
  const staged = await runGit(repo, ["diff", "--cached", "--quiet"]);
  if (staged.status === 1) {
    const args = ["-c", "user.useConfigOnly=true", "commit", "-q", "-m", message];
    const commit = await runGit(repo, args);
    if (commit.status !== 0) {
      if (/user\.(name|email)|identity|who you are/i.test(commit.stderr)) {
        throw new Error(`git identity is not configured in ${repo}: set user.name and user.email`);
      }
      throw failure(args, commit);
    }
  } else if (staged.status !== 0) {
    throw failure(["diff"], staged);
  }

  const before = await head(repo);
  const ref = await upstreamRef(repo);
  if (ref && (await counts(repo, ref)).ahead === 0) return { commit: before, pushed: true };

  const { pushed, reason } = await pushWithRetry(repo);
  const commit = await head(repo);
  return reason ? { commit, pushed, reason } : { commit, pushed };
}

export const STALE_LOCK_MS = 10 * 60_000;
// A lock this old is taken over even when its pid still answers: a sync that has run this long, or a
// pid the system handed to an unrelated process, must not park the device forever.
export const LIVE_LOCK_MAX_MS = 60 * 60_000;

export interface LockOptions {
  dir?: string;
  staleMs?: number;
  name?: string;
}

interface LockBody {
  pid: number;
  machine: string;
  at: number;
  owner: string;
}

interface LockState {
  body: LockBody | null;
  ageMs: number;
}

// The lock as it reads now, or null when there is no file to take over. An unreadable body is judged by mtime.
const lockState = (file: string): LockState | null => {
  try {
    const text = readFileSync(file, "utf8");
    const body = JSON.parse(text) as LockBody;
    if (body && typeof body === "object" && typeof body.at === "number") return { body, ageMs: Date.now() - body.at };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    // unreadable body: fall back to mtime
  }
  try {
    return { body: null, ageMs: Date.now() - statSync(file).mtimeMs };
  } catch {
    return null;
  }
};

// Random id kept in the per-machine temp dir, so a roamed config dir does not carry it to another
// machine and a hostname change does not alter it.
export function machineId(): string {
  const file = join(tmpdir(), `${NAME}-machine-id`);
  const read = () => readFileSync(file, "utf8").trim();
  try {
    return read();
  } catch {
    // not created yet
  }
  const id = randomBytes(16).toString("hex");
  try {
    writeFileSync(file, id, { flag: "wx" });
    return id;
  } catch {
    try {
      return read();
    } catch {
      return id;
    }
  }
}

const readOwner = (file: string): string | null => lockState(file)?.body?.owner ?? null;

const pidRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A lock written by a process that still runs on this machine is held, whatever its age: taking it
// over would put a second writer inside the section. A body from another machine, or from this process
// itself (an earlier release that failed), can only be judged by age.
const heldByLiveProcess = (state: LockState): boolean => {
  const body = state.body;
  return (
    body !== null &&
    body.machine === machineId() &&
    typeof body.pid === "number" &&
    body.pid > 0 &&
    body.pid !== process.pid &&
    state.ageMs < LIVE_LOCK_MAX_MS &&
    pidRunning(body.pid)
  );
};

// An owner that is gone from this machine cannot be inside the section, so its lock is free at once.
const deadOnThisMachine = ({ body }: LockState): boolean =>
  body !== null && body.machine === machineId() && typeof body.pid === "number" && body.pid > 0 && body.pid !== process.pid && !pidRunning(body.pid);

const lockIsStale = (state: LockState, staleMs: number): boolean =>
  (state.ageMs >= staleMs || deadOnThisMachine(state)) && !heldByLiveProcess(state);

// Takes the lock file out of the way with one rename, then deletes only a body this call wrote. A
// newer owner's lock is put back, so an old owner can never delete it.
function releaseLock(file: string, owner: string): void {
  if (readOwner(file) !== owner) return;
  const moved = `${file}.${owner}.released`;
  try {
    renameSync(file, moved);
  } catch {
    return; // already released or taken over
  }
  let restored = true;
  try {
    // another owner's lock replaced ours between the read and the rename: restore it, never clobbering
    if (readOwner(moved) !== owner) writeFileSync(file, readFileSync(moved, "utf8"), { flag: "wx" });
  } catch {
    // a third process re-created the lock first: its file stays, and the newer body keeps its own name
    restored = false;
  }
  if (!restored) return;
  try {
    unlinkSync(moved);
  } catch {
    // already gone
  }
}

export async function withLock<T>(fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T | "busy"> {
  const dir = opts.dir ?? configDir();
  const file = join(dir, opts.name ?? "sync.lock");
  const owner = randomBytes(8).toString("hex");
  const body = JSON.stringify({ pid: process.pid, machine: machineId(), at: Date.now(), owner } satisfies LockBody);
  mkdirSync(dir, { recursive: true });
  if (!acquireLock(file, owner, body, opts.staleMs ?? STALE_LOCK_MS)) return "busy";
  try {
    return await fn();
  } finally {
    releaseLock(file, owner);
  }
}

// True when this call created the lock. A contender never waits: it either creates the file, takes
// over a lock it read as stale, or reports busy.
function acquireLock(file: string, owner: string, body: string, staleMs: number): boolean {
  try {
    writeFileSync(file, body, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }

  const held = lockState(file);
  if (held === null) {
    // the lock vanished while we read it: compete for the free path instead of claiming a replacement
    try {
      writeFileSync(file, body, { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }
  if (!lockIsStale(held, staleMs)) return false;

  const claimed = `${file}.${owner}.stale`;
  try {
    renameSync(file, claimed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  try {
    const taken = lockState(claimed);
    if (taken === null || !lockIsStale(taken, staleMs)) {
      // claimed a lock another process had just taken over: put it back without displacing a newer one
      try {
        writeFileSync(file, readFileSync(claimed, "utf8"), { flag: "wx" });
      } catch {
        // a third process re-created the lock first; it keeps the section
      }
      return false;
    }
    writeFileSync(file, body, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(claimed);
    } catch {
      // already gone
    }
  }
}
