import { externalFiles } from "../inventory.js";
import { formatLogLine, log, logResult, type LogLine } from "../journal.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { effective, explain, matrix, sourceMode, sourcesOf, type Explanation } from "../policy/resolve.js";
import { checkExport, exportPatch, resolveExport } from "../render/exports.js";
import { planSync, status } from "../status.js";
import { sync } from "../sync.js";
import {
  checkAgents, checkItem, expandItems, externalOf, listText, loadWorkspace, note, refused, resolveRepo, resolvedState, result, ruleLocation, ruleText,
  scopeLabel, targetLabel, usage, type Invocation, type Scope, type Workspace,
} from "./common.js";

const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;

function pluginOf(ws: Workspace, item: string): string | null {
  const name = item.replace(/^skill:/, "");
  const hit = Object.entries(externalOf(ws)).find(([k, e]) => k.startsWith("plugin:") && e.provides.some((p) => p.startsWith("skill:") && p.endsWith(`:${name}`)));
  return hit ? hit[0].slice("plugin:".length) : null;
}

function externalNote(ws: Workspace, item: string): string {
  const hit = Object.entries(externalOf(ws)).find(([, e]) => e.provides.includes(item));
  if (!hit) return "";
  const files = externalFiles(ws.inventory, hit[0]);
  return `. ${listText(files)} ${files.length === 1 ? "records" : "record"} ${hit[0]}, owned by ${hit[1].owner ?? "its source"}`;
}

function reason(ws: Workspace, item: string, agent: string, scope: Scope, e: Explanation): string {
  if (e.retired) return `${POLICY_FILE} [skills] retires ${item}. Retirement takes precedence over every rule`;
  const loc = (r: (typeof e.decidedBy)[number]) => ruleLocation(ws, r);
  const over = e.blockedGrants[0];
  const deny = e.decidedBy.find((r) => r.verb === "deny");
  const only = e.decidedBy.find((r) => r.verb === "only");
  const give = e.decidedBy.find((r) => r.verb === "give");
  let text: string;
  if (e.visible) text = `${loc(give!)} gives this target. ${only ? `The only at ${loc(only)} includes it` : "No only or deny rule excludes it"}`;
  else if (deny) text = `${loc(deny)} denies this target. ${over ? `That deny takes precedence over the give at ${loc(over)}` : "No rule gives it here either"}`;
  else if (only) text = `${loc(only)} limits ${item} to ${targetLabel(ws, only.to)}. ${over ? `That only takes precedence over the give at ${loc(over)}` : "No rule gives it here either"}`;
  else if (e.observed) text = `No rule names ${item} for ${agentLabel(agent)} in ${scopeLabel(ws, scope.id)}. ${NAME} leaves it as the agent has it`;
  else text = `No rule gives ${item} to ${agentLabel(agent)} in ${scopeLabel(ws, scope.id)}. Nothing selects it`;
  if (ws.registry[agent]?.pluginOverride && effective(ws.policy, agent, scope.repo).usePlugin.includes(item)) {
    const rule = ws.policy.rules.find((r) => r.verb === "use_plugin" && r.items.includes(item));
    const plugin = pluginOf(ws, item);
    text += `. ${rule ? `A use_plugin rule (${ruleText(ws, rule)})` : "A use_plugin rule"} selects the ${plugin ? `${plugin} ` : ""}plugin copy for ${agentLabel(agent)}`;
  }
  if (item.startsWith("skill:")) {
    for (const alias of sourcesOf(ws.policy, item.slice("skill:".length))) {
      text += sourceMode(ws.policy, alias, agent) === "native"
        ? `. ${agentLabel(agent)} loads it through the native install of source:${alias}`
        : `. It comes from source:${alias} at ${ws.policy.sources[alias]!.pin.slice(0, 7)}`;
    }
  }
  return text + externalNote(ws, item);
}

async function scopeOf(ws: Workspace, repo?: string): Promise<Scope | Result> {
  if (!repo) return { id: "user", repo: null };
  const id = resolveRepo(ws, repo);
  return typeof id === "string" ? { id: `repo:${id}`, repo: id } : id;
}

export async function explainCommand(inv: Invocation, item: string, f: { agent?: string[]; repo?: string }): Promise<Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const bad = checkItem(ws, item) ?? checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const scope = await scopeOf(ws, f.repo);
  if ("status" in scope) return scope;
  const agents = f.agent?.length ? f.agent : ws.agents;
  const effect: Effect[] = [];
  const groups = new Map<string, string[]>();
  for (const it of expandItems(ws.policy, [item])) {
    for (const agent of agents) {
      const e = explain(ws.policy, it, agent, scope.repo);
      const s = resolvedState(e);
      effect.push({ item: it, agent, scope: scope.id, layer: "policy", before: s, after: s, state: "unchanged" });
      const why = reason(ws, it, agent, scope, e);
      groups.set(why, [...(groups.get(why) ?? []), agentLabel(agent)]);
    }
  }
  const unchanged = [...groups].map(([why, who]) => note("explained", groups.size === 1 ? why : `${listText([...new Set(who)])}: ${why}`));
  return result("no_change", { changedText: "Nothing. Explain is read-only.", effect, unchanged });
}

export async function matrixCommand(inv: Invocation, f: { agent?: string; repo?: string }): Promise<Result> {
  if (f.agent && f.repo) return usage("Use --repo or --agent, not both.");
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  let axis: { repo: string | null } | { agent: string };
  if (f.agent) {
    const bad = checkAgents(ws, [f.agent]);
    if (bad) return bad;
    axis = { agent: f.agent };
  } else {
    const scope = await scopeOf(ws, f.repo);
    if ("status" in scope) return scope;
    axis = { repo: scope.repo };
  }
  const m = matrix(ws.policy, axis);
  const effect: Effect[] = [];
  for (const row of m.rows) {
    m.columns.forEach((col, i) => {
      const agent = "agent" in axis ? axis.agent : col;
      const repo = "agent" in axis ? (col === "user" ? null : col) : axis.repo;
      const s = resolvedState(explain(ws.policy, row.item, agent, repo));
      const cell = row.cells[i]!;
      const first = cell.decidedBy.find((r) => (r.verb === "give") === cell.on) ?? cell.decidedBy[0];
      effect.push({
        item: row.item, agent, scope: repo ? `repo:${repo}` : "user", layer: "policy", before: s, after: s, state: "unchanged",
        reason: first ? `${ruleLocation(ws, first)} ${ruleText(ws, first)}` : "No rule selects it",
      });
    });
  }
  return result("no_change", {
    changedText: "Nothing. Matrix is read-only.", effectView: "table", effect,
    unchanged: [note("matrix", `Rows show the ${POLICY_FILE} resolution. Rendered config was not checked`)],
  });
}

export async function logCommand(since?: string): Promise<{ result: Result; events: LogLine[] }> {
  let date: Date | undefined;
  if (since) {
    date = new Date(since);
    if (Number.isNaN(date.getTime())) return { result: usage(`--since needs a date or time, such as 2026-11-01; got ${since}.`), events: [] };
  }
  return { result: logResult(), events: await log(date ? { since: date } : {}) };
}

export const formatEvents = (events: LogLine[]) => events.map(formatLogLine);

export interface PatchResult {
  result: Result;
  patch: string;
}

// A13: the patch status points at, for the user to open a PR in the repo holding the export.
export async function exportPatchCommand(inv: Invocation, input: string, f: { repo?: string }): Promise<PatchResult | Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const item = input.replace(/^skill:/, "");
  const bad = checkItem(ws, `skill:${item}`);
  if (bad) return bad;
  const exports = Object.entries(ws.policy.exports).filter(([, skills]) => item in skills);
  if (!exports.length) {
    return refused("export_missing", {
      effectNote: "None. No export to update.", unchanged: `${POLICY_FILE} [exports] has no copy of skill:${item}`,
      needs: "Name an exported skill, or export it first", next: `Run ${NAME} status to see the exports`,
    });
  }
  let identity: string | Result | null = f.repo ? resolveRepo(ws, f.repo) : null;
  if (identity && typeof identity !== "string") return identity;
  identity ??= exports.length === 1 ? resolveRepo(ws, exports[0]![0]) : null;
  if (identity && typeof identity !== "string") return identity;
  if (!identity) {
    return usage(`Name the repo holding the exported copy with --repo; ${POLICY_FILE} [exports] lists ${listText(exports.map(([name]) => name))}.`);
  }
  const co = ws.checkouts.find((c) => c.identity === identity || c.path === identity);
  if (!co) {
    return refused("export_repo_missing", {
      effectNote: "None. No checkout for that repo.", unchanged: `No checkout under the search roots has identity ${identity}`,
      needs: "Open the repo on this device, or sync where it lives", next: `Run ${NAME} status to check the search roots`,
    });
  }
  const entry = { skill: item, mode: exports.find(([name]) => name === identity)?.[1][item] ?? "mirror" };
  const resolved = resolveExport(entry, ws.library, co.path);
  if (!resolved) {
    return refused("export_missing", {
      effectNote: "None. No exported copy on disk.", unchanged: `${co.path} has no exported copy of skill:${item}`,
      needs: "Check where the export lives", next: `Run ${NAME} status`,
    });
  }
  const state = await checkExport(entry, ws.library, co.path);
  const patch = await exportPatch(resolved);
  const scope = `repo:${co.identity ?? co.path}`;
  const effect: Effect[] = [{ item: `skill:${item}`, agent: "all", scope, layer: "source", before: state, after: state, state: "unchanged" }];
  if (!patch) {
    return {
      patch,
      result: result("no_change", {
        changedText: "Nothing. Export patch is read-only.", effect,
        unchanged: [note("in_sync", `The copy of ${item} in ${scopeLabel(ws, scope)} matches the library`)],
      }),
    };
  }
  return {
    patch,
    result: result("no_change", {
      changedText: "Nothing. Export patch is read-only.", effect,
      unchanged: [note("export_patch", `The patch below brings ${item} in ${scopeLabel(ws, scope)} up to the library master`)],
      next: [`Apply the patch in ${scopeLabel(ws, scope)} and open a PR.`],
    }),
  };
}

export const statusCommand = (inv: Invocation) => status(inv.deps);

// A11: --dry-run previews the sync with the same planners and writes nothing.
export const syncCommand = (inv: Invocation, here: boolean) =>
  inv.flags.dryRun ? planSync(inv.deps, { scope: here ? "here" : "all" }) : sync({ scope: here ? "here" : "all", quiet: false }, inv.deps);
