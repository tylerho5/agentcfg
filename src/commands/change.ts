import { renameSync, writeFileSync } from "node:fs";
import { safeMessage } from "../agents/mcpserver.js";
import { checkControl } from "../external.js";
import { appendJournal, utc } from "../journal.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type NeedsYou, type Result, type Unchanged } from "../output.js";
import { parsePolicy } from "../policy/parse.js";
import { visible } from "../policy/resolve.js";
import { parseItemId, type Policy, type Rule, type Target } from "../policy/types.js";
import { classifyRemote, commitAndPush, fetchFailureAction, pull, pushFailureAction, remoteReasonLine, withLock } from "../repo.js";
import { loadState, saveState } from "../state.js";
import { commitPendingEdits, countRange, git, readDevice, recordOwnEdits, syncLocked, uncommitted } from "../sync.js";
import {
  commandLine, explainAt, expandItems, invalid, isWide, listText, loadWorkspace, needs, note, plural, policyPath, refused,
  resolvedState, result, ruleName, scopesFor, type Invocation, type Scope, type Workspace,
} from "./common.js";
import { findSecret, secretRefusal } from "./secret.js";

export interface Proposal {
  op: string;
  summary: string;
  items: string[];
  targets: Target[];
  targetAgents?: string[];
  rule?: Rule;
  edit: (text: string) => string;
  alreadyText?: () => string;
  noOpIfInvisible?: boolean;
  skipPlan?: boolean;
  libraryExtra?: string[];
  paths?: string[];
  beforeWrite?: () => void;
  undo?: () => void;
  decorate?: (r: Result) => Result;
}

const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;

export const busy = () =>
  refused("sync_busy", {
    effectNote: "None. Another run holds the lock.", unchanged: `${POLICY_FILE} and harness files. Another ${NAME} run holds the lock`,
    needs: "Wait for it to finish", next: "Retry in a moment",
  });

export const failed = (e: unknown) =>
  refused("command_failed", { effectNote: "None.", unchanged: `${NAME} stopped before writing (${safeMessage(e)})`, needs: "Fix the cause", next: "Retry the command" });

async function pullGuard(): Promise<Result | NeedsYou | null> {
  const loaded = readDevice();
  if (!("device" in loaded)) return null;
  const { repo, device } = loaded.device;
  let r = await pull(repo).catch(() => null);
  if (r?.state === "dirty") {
    const own = await commitPendingEdits(loaded.device).catch((e: unknown) => uncommitted(repo, [POLICY_FILE], e));
    if (own === "committed") r = await pull(repo).catch(() => null);
    else if (own !== "none") {
      return refused("uncommitted_sync_edits", {
        effect: [{ item: "library", agent: "all", scope: `device:${device}`, layer: "git", before: "dirty", after: "dirty", state: "unchanged" }],
        unchanged: `The clone holds edits ${NAME} wrote and could not commit. ${NAME} did not edit, render, or push`,
        needs: own.action, next: `Fix that, then retry`,
      });
    }
  }
  const gitEffect = (s: string): Effect => ({ item: "library", agent: "all", scope: `device:${device}`, layer: "git", before: s, after: s, state: "unchanged" });
  if (r?.state === "dirty") {
    const rows = ((await git(repo, ["status", "--porcelain"])) ?? "").split("\n").filter(Boolean);
    const untracked = rows.filter((l) => l.startsWith("??")).length;
    return refused("dirty_clone", {
      effect: [gitEffect("dirty")],
      unchanged: `The clone has ${plural(rows.length - untracked, "modified file")} and ${plural(untracked, "untracked file")}. ${NAME} did not pull, render, or push`,
      needs: "Commit or move your local changes", next: `Resolve the local changes, then run ${NAME} sync`,
    });
  }
  if (r?.state === "diverged") {
    const ahead = await countRange(repo, ["@{u}..HEAD"]);
    const behind = await countRange(repo, ["HEAD..@{u}"]);
    return refused("diverged_clone", {
      effect: [gitEffect(`ahead ${ahead}, behind ${behind}`)],
      unchanged: `The local and remote branches have different commits. ${NAME} did not merge, render, or push`,
      needs: "Reconcile the branches", next: `Resolve the Git history, then run ${NAME} sync`,
    });
  }
  return r?.state === "fetch_failed" ? fetchFailureAction(r.detail, repo, `run ${NAME} sync`) : null;
}

export async function mutate(inv: Invocation, fn: (ws: Workspace) => Promise<Result> | Result): Promise<Result> {
  try {
    const r = await withLock(async () => {
      const guard = inv.flags.dryRun ? null : await pullGuard();
      if (guard && "status" in guard) return guard;
      const ws = await loadWorkspace(inv.deps);
      const res = isWorkspace(ws) ? await fn(ws) : ws;
      if (guard && res.status !== "refused" && res.status !== "planned" && !res.needsYou.some((n) => REMOTE_CODES.has(n.reason_code))) {
        res.needsYou.push(guard);
        if (!res.next.length) res.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
      }
      return res;
    });
    return r === "busy" ? busy() : r;
  } catch (e) {
    return failed(e);
  }
}

export const propose = (inv: Invocation, build: (ws: Workspace) => Proposal | Result) =>
  mutate(inv, (ws) => {
    const p = build(ws);
    return "status" in p ? p : apply(inv, ws, p);
  });

const configState = (item: string, on: boolean) => (on ? "enabled" : parseItemId(item)?.kind === "mcp" ? "disabled" : "absent");

function compact(effects: Effect[]): Effect[] {
  const key = (e: Effect) => `${e.item}|${e.agent}|${e.before}|${e.after}`;
  const user = new Set(effects.filter((e) => e.scope === "user").map(key));
  return effects.filter((e) => e.scope === "user" || !user.has(key(e)));
}

function diff(ws: Workspace, after: Policy, items: string[], scopes: Scope[], state: Effect["state"]): Effect[] {
  const out: Effect[] = [];
  for (const item of items) {
    for (const agent of ws.agents) {
      for (const s of scopes) {
        const a = visible(ws.policy, item, agent, s.repo);
        const b = visible(after, item, agent, s.repo);
        if (a !== b) out.push({ item, agent, scope: s.id, layer: "config", before: configState(item, a), after: configState(item, b), state });
      }
    }
  }
  return out;
}

export function noChange(ws: Workspace, p: Pick<Proposal, "items" | "targets" | "targetAgents" | "summary">, reason?: string): Result {
  const items = expandItems(ws.policy, p.items);
  const agents = p.targetAgents?.length ? p.targetAgents : ws.agents;
  const scopes = scopesFor(ws, p.targets);
  type Pair = { item: string; agent: string; scope: Scope; e: ReturnType<typeof explainAt> };
  const pairs: Pair[] = [];
  const at = (item: string, agent: string, scope: Scope) => ({ item, agent, scope, e: explainAt(ws.policy, item, agent, scope) });
  for (const item of items) for (const agent of agents) for (const scope of scopes) {
    const pr = at(item, agent, scope);
    if (pr.e.visible || pr.e.blockedGrants.length || pr.e.retired) pairs.push(pr);
  }
  const fallback = scopes.find((s) => s.id === "user") ?? scopes[0];
  if (!pairs.length && fallback) for (const item of items) for (const agent of agents) pairs.push(at(item, agent, fallback));
  const effect = compact(pairs.map(({ item, agent, scope, e }): Effect => {
    const s = resolvedState(e);
    return { item, agent, scope: scope.id, layer: "policy", before: s, after: s, state: "unchanged" };
  }));
  let text = reason;
  if (!text) {
    const decided = pairs.find((x) => x.e.decidedBy.length);
    if (decided) {
      const rule = decided.e.decidedBy.find((r) => r.verb !== "give") ?? decided.e.decidedBy[0]!;
      const who = [...new Set(pairs.filter((x) => x.e.decidedBy.some((r) => r.id === rule.id)).map((x) => agentLabel(x.agent)))];
      text = `Rule ${ruleName(ws, rule)} already keeps ${decided.item} ${decided.e.visible ? "on" : "off"} for ${listText(who)}. Nothing was written`;
    } else {
      text = `No rule gives ${listText(items)} to this target. Nothing was written`;
    }
  }
  return result("no_change", { effect, unchanged: [note("already_matches", text)] });
}

const EXTERNAL_STATE: [string, string, string][] = [
  ["plugin:", "org-enabled", `Change the org policy, then run ${NAME} sync`],
  ["connector:", "connected", `Change the connector in claude.ai, then run ${NAME} sync`],
  ["repo-skills:", "team-committed", `Change the committed copy in that repo, then run ${NAME} sync`],
  ["repo-mcp:", "team-committed", `Change the committed .mcp.json in that repo, then run ${NAME} sync`],
];

function singleRepoScope(t: Target): string {
  const repos = t.repos === undefined ? ["*"] : [t.repos].flat();
  return repos.length === 1 && !repos[0]!.includes("*") ? `repo:${repos[0]}` : "everywhere";
}

function refusals(ws: Workspace, p: Proposal): Result | null {
  const rule = p.rule;
  if (!rule) return null;
  const target = p.targets[0] ?? {};
  const everywhere = target.repos === undefined || [target.repos].flat().includes("*");
  if (rule.verb === "give" && everywhere) {
    for (const item of rule.items) {
      const parsed = parseItemId(item);
      if (parsed?.kind !== "mcp" || !ws.policy.mcp[parsed.name]?.sensitive) continue;
      const agents = target.agents?.length ? target.agents : ["all"];
      const on = ws.agents.some((a) => visible(ws.policy, item, a, null));
      return refused("sensitive_everywhere", {
        effect: agents.map((agent) => ({ item, agent, scope: "everywhere", layer: "policy", before: on ? "given" : "unselected", after: on ? "given" : "unselected", state: "unchanged" as const })),
        unchanged: `${item} is sensitive. ${NAME} will not give it to everywhere`,
        needs: "Choose named repos and agents", next: "Replace everywhere with those targets, then retry",
      });
    }
  }
  const mcpNames = rule.items.map(parseItemId).filter((x) => x?.kind === "mcp").map((x) => x!.name);
  const secret = mcpNames.length ? findSecret(ws.text, mcpNames) : null;
  if (secret) return secretRefusal(secret, target.agents?.length ? target.agents : ["all"], singleRepoScope(target));
  const owned = new Set([...[...ws.library.keys()].map((n) => `skill:${n}`), ...Object.keys(ws.policy.mcp).map((n) => `mcp:${n}`)]);
  const refusal = checkControl({ ...rule, items: expandItems(ws.policy, rule.items) }, ws.policy.external, owned);
  if (refusal) {
    const entry = ws.policy.external[refusal.entry]!;
    const [, state, next] = EXTERNAL_STATE.find(([prefix]) => refusal.entry.startsWith(prefix)) ?? ["", "external", `Change it at its source, then run ${NAME} sync`];
    const named = (target.agents ?? entry.agents).filter((a) => entry.agents.includes(a));
    const agents = named.length ? named : entry.agents.length ? entry.agents : ["all"];
    return refused("external_read_only", {
      effect: agents.map((agent) => ({ item: refusal.item, agent, scope: singleRepoScope(target), layer: "external", before: state, after: state, state: "unchanged" as const })),
      unchanged: `${POLICY_FILE} [external."${refusal.entry}"] records this ${refusal.source_kind}. ${NAME} cannot change it`,
      needs: refusal.owner_action, next,
    });
  }
  return null;
}

function needsPlan(ws: Workspace, p: Proposal, after: Policy, items: string[], scopes: Scope[]): boolean {
  if (p.targets.some(isWide)) return true;
  if (items.some((i) => {
    const parsed = parseItemId(i);
    return parsed?.kind === "mcp" && (ws.policy.mcp[parsed.name]?.sensitive || after.mcp[parsed.name]?.sensitive);
  })) return true;
  return scopes.some((s) => items.some((i) =>
    ws.agents.some((a) => visible(ws.policy, i, a, s.repo)) && !ws.agents.some((a) => visible(after, i, a, s.repo))));
}

function otherAgents(ws: Workspace, p: Proposal, effect: Effect[]) {
  const hit = new Set(effect.map((e) => e.agent));
  const rest = ws.agents.filter((a) => !hit.has(a));
  if (!effect.length) return [note("no_effect", "Every agent selection. No rule resolves differently")];
  const out: Unchanged[] = [];
  const outside = rest.filter((a) => p.targetAgents?.length && !p.targetAgents.includes(a)).map(agentLabel);
  const matched = rest.filter((a) => !p.targetAgents?.length || p.targetAgents.includes(a)).map(agentLabel);
  if (outside.length) out.push(note("not_targeted", `${listText(outside)}. ${outside.length === 1 ? "It is not" : outside.length === 2 ? "Neither is" : "None is"} a target of this rule`, outside));
  if (matched.length) out.push(note("already_matches", `${listText(matched)}. ${matched.length === 1 ? "Its" : "Their"} selection already matched`, matched));
  return out;
}

function planned(inv: Invocation, effect: Effect[], needsYes: boolean): Result {
  if (inv.flags.dryRun) {
    const argv = inv.argv.filter((a) => a !== "--dry-run");
    if (needsYes && !argv.includes("--yes")) argv.push("--yes");
    return result("planned", {
      changedText: "Nothing. This is a dry run.", effect,
      unchanged: [note("dry_run", `${POLICY_FILE} and harness files. --dry-run writes nothing`)], next: [commandLine(argv)],
    });
  }
  const n = effect.length;
  return result("planned", {
    changedText: "Nothing. This is a plan.", effect,
    unchanged: [note("confirmation_required", `${POLICY_FILE} and harness files. This change needs --yes`)],
    needsYou: [needs("confirmation_required", n === 1 ? "Review this effect" : `Review these ${n} effects`)],
    next: [commandLine([...inv.argv, "--yes"])],
  });
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

async function apply(inv: Invocation, ws: Workspace, p: Proposal): Promise<Result> {
  const pre = refusals(ws, p);
  if (pre) return pre;
  let next: string;
  try {
    next = p.edit(ws.text);
  } catch (e) {
    return invalid((e as Error).message, POLICY_FILE);
  }
  if (next === ws.text) return noChange(ws, p, p.alreadyText?.());
  const parsed = parsePolicy(next, [...ws.library.keys(), ...(p.libraryExtra ?? [])]);
  if (parsed.errors.length) return invalid(parsed.errors[0]!.message, parsed.errors[0]!.location);
  const after = parsed.policy;
  const items = expandItems(after, expandItems(ws.policy, p.items));
  const onlyInvolved = [ws.policy, after].some((pol) =>
    pol.rules.some((r) => r.verb === "only" && expandItems(pol, r.items).some((i) => items.includes(i))));
  const scopes = scopesFor(ws, onlyInvolved ? [...p.targets, { repos: "*" }] : p.targets);
  const all = diff(ws, after, items, scopes, "applied");
  if (p.noOpIfInvisible && all.length === 0) return noChange(ws, p);
  const wide = !p.skipPlan && needsPlan(ws, p, after, items, scopes);
  if (inv.flags.dryRun || (wide && !inv.flags.yes)) {
    return planned(inv, compact(all.map((e) => ({ ...e, state: "planned" as const }))), wide);
  }

  try {
    p.beforeWrite?.();
    writeAtomic(policyPath(ws), next);
  } catch (e) {
    p.undo?.();
    return failed(e);
  }
  const effect = compact(all);
  let base = result("applied", {
    changed: [{ operation: p.op, item: p.items.join(", "), summary: p.summary }], effect,
    unchanged: otherAgents(ws, p, effect),
    ...(effect.length ? {} : { effectNote: "None. No agent or scope resolves differently." }),
  });
  if (p.decorate) base = p.decorate(base);
  return commitAndRender(inv, ws, `${NAME}: ${p.summary}`, p.paths ?? [], base);
}

const REMOTE_CODES = new Set(["fetch_failed", "push_auth", "push_rejected"]);
const SYNC_OWN_OPS = new Set(["adopt", "give", "capture"]);
function pushFailed(inv: Invocation, ws: Workspace, res: Result, short: string, reason: string | undefined) {
  const kind = classifyRemote(reason);
  try {
    appendJournal([{
      timestamp: utc((inv.deps.clock ?? (() => new Date()))()), event: "push_rejected", item: "library", agent: "all",
      scope: `device:${ws.device.device}`, layer: "git", before: `local:${short}`, after: `local:${short}`, reason_code: kind,
    }]);
  } catch {
    // the journal is history only
  }
  if (kind === "offline") res.unchanged.push(note("push_pending", `Commit ${short} waits for the remote (${remoteReasonLine(reason)}); the next sync pushes it`));
  else res.needsYou.push(pushFailureAction(kind, short, reason, ws.repo, `run ${NAME} sync`));
}

export async function commitAndRender(inv: Invocation, ws: Workspace, message: string, paths: string[], res: Result): Promise<Result> {
  const files = [POLICY_FILE, ...paths];
  try {
    const push = await commitAndPush(ws.repo, message, files);
    res.commit = push.commit;
    res.pushed = push.pushed;
    if (!push.pushed) pushFailed(inv, ws, res, push.commit.slice(0, 7), push.reason);
  } catch (e) {
    try {
      const state = loadState();
      recordOwnEdits(ws.repo, state, true, paths);
      saveState(state);
    } catch {
      // the next sync reports the dirty clone instead
    }
    res.needsYou.push(uncommitted(ws.repo, files, e));
  }
  const ts = utc((inv.deps.clock ?? (() => new Date()))());
  try {
    appendJournal(res.effect.map((e) => ({ timestamp: ts, event: "applied", item: e.item, agent: e.agent, scope: e.scope, layer: e.layer, before: e.before, after: e.after, reason_code: null })));
  } catch {
    // the journal is history only
  }
  const rendered = await syncLocked({ scope: "all", quiet: true }, inv.deps, ws.device);
  const own = rendered.effect.filter((e) => e.layer !== "config");
  const ownItems = new Set(own.map((e) => e.item));
  res.changed.push(...rendered.changed.filter((c) => SYNC_OWN_OPS.has(c.operation) && ownItems.has(c.item)));
  res.effect.push(...own);
  const seen = new Set(res.needsYou.map((n) => `${n.reason_code}|${n.action}`));
  for (const n of rendered.needsYou) {
    if (n.reason_code === "uncommitted_sync_edits" && res.needsYou.some((x) => x.reason_code === n.reason_code)) continue;
    if (REMOTE_CODES.has(n.reason_code) && res.needsYou.some((x) => REMOTE_CODES.has(x.reason_code))) continue;
    if (!seen.has(`${n.reason_code}|${n.action}`)) res.needsYou.push(n);
  }
  if (res.needsYou.length && !res.next.length) res.next = [`Fix the items under Needs you, then run ${NAME} sync.`];
  return res;
}
