import { basename } from "node:path";
import { checkoutAt, type Checkout } from "../device.js";
import { canonicalDef, knownItems, listText, ruleName, seenRepos, targetDef, type Workspace } from "../commands/common.js";
import { normalizeRemote } from "../identity.js";
import { installsOf, nativeSourceOf, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { agentLabel } from "../output.js";
import { ruleId } from "../policy/edit.js";
import { expandItems, explain, sourceMode, type RuleRef } from "../policy/resolve.js";
import { parseItemId, type Policy, type Rule, type Target } from "../policy/types.js";
import { cellAt, pluginsAt, pluginSkills, type PluginState } from "../render/plugin-state.js";

export type CellState = "on" | "off" | "unset" | "plugin" | "observed" | "n/a";
export interface Cell { state: CellState; readOnly: null | { reason: string }; tracked: boolean }
export interface Row { item: string; group: "plugin" | "mcp" | "skill"; cells: Record<string, Cell> }
// identity null is user scope
export interface Project { name: string; identity: string | null; path: string | null }

// What the UI runs for a toggle: ruleCommand(inv, command, item, flags) for give and deny, revoke(inv, item, id, flags) for revoke.
export interface Invocation {
  command: "give" | "deny" | "revoke";
  item: string;
  agents?: string[];
  repo?: string;
  // revoke removes this one rule; agents and repo then only describe the cell
  id?: string;
  argv: string[];
}

// A toggle the model will not run, with the reason to show.
export interface Refusal { refused: true; reason: string }

export const USER_SCOPE: Project = { name: "user scope", identity: null, path: null };

const key = (identity: string) => normalizeRemote(identity).toLowerCase();
const lastSegment = (identity: string) => identity.split("/").pop() ?? identity;

export function projects(ws: Workspace): Project[] {
  const found = new Map<string, { identity: string; name?: string; path?: string }>();
  const add = (identity: string) => {
    const k = key(identity);
    const cur = found.get(k) ?? { identity: normalizeRemote(identity) };
    found.set(k, cur);
    return cur;
  };
  for (const [name, t] of Object.entries(ws.policy.targets)) {
    const repos = t.repos === undefined ? [] : [t.repos].flat().filter((r) => !r.includes("*"));
    for (const r of repos) {
      const p = add(r);
      if (repos.length === 1) p.name ??= name;
    }
  }
  for (const [identity, path] of seenRepos()) add(identity).path = path;
  const out = [...found.values()].map((p) => ({ name: p.name ?? (p.path ? basename(p.path) : lastSegment(p.identity)), identity: p.identity, path: p.path ?? null }));
  return [USER_SCOPE, ...out.sort((a, b) => a.name.localeCompare(b.name) || a.identity.localeCompare(b.identity))];
}

interface Context {
  ws: Workspace;
  repo: string | null;
  inventory: DeviceInventory;
  on: PluginState;
  viewOnly: boolean;
}

async function checkoutOf(ws: Workspace, project: Project): Promise<Checkout | null> {
  if (!project.identity) return null;
  const known = ws.checkouts.find((c) => c.identity && key(c.identity) === key(project.identity!));
  if (known) return known;
  return project.path ? checkoutAt(project.path).catch(() => null) : null;
}

async function context(ws: Workspace, project: Project, device: string): Promise<Context> {
  const viewOnly = device !== ws.device.device;
  const inventory = ws.inventory[device] ?? { device, observedAt: "", plugins: [], external: {} };
  const checkout = viewOnly ? null : await checkoutOf(ws, project);
  const on = await pluginsAt({ registry: ws.registry, agents: ws.agents, inventory, checkout });
  return { ws, repo: project.identity, inventory, on, viewOnly };
}

const isPluginGroup = (item: string) => ["plugin", "source"].includes(parseItemId(item)?.kind ?? "");

function installs(ctx: Context, item: string, agent: string): PluginEntry[] {
  const entries = ctx.inventory.plugins.filter((p) => p.agent === agent);
  const parsed = parseItemId(item)!;
  if (parsed.kind === "source") return entries.filter((p) => nativeSourceOf(p) === parsed.name);
  const hits = installsOf(entries, parsed.name);
  return hits === "ambiguous" ? [] : hits;
}

const installedAnywhere = (ws: Workspace, name: string, agent: string) => Object.values(ws.inventory).some((inv) => {
  const hits = installsOf(inv.plugins.filter((p) => p.agent === agent), name);
  return hits === "ambiguous" || hits.length > 0;
});

// The agent's own plugin lever governs this cell: plugin items, and native-mode sources.
const viaPluginLever = (p: Policy, item: string, agent: string) => {
  const parsed = parseItemId(item);
  return parsed?.kind === "plugin" || (parsed?.kind === "source" && sourceMode(p, parsed.name, agent) === "native");
};

function leverReason(ctx: Context, item: string, agent: string, found: PluginEntry[]): string | null {
  const lever = ctx.ws.registry[agent]?.pluginToggle;
  if (!lever) return ctx.repo ? `${agentLabel(agent)} cannot turn plugins on or off per repo` : `${agentLabel(agent)} has no plugin lever`;
  if (ctx.repo && lever.kind === "pi-packages") {
    const user = cellAt(ctx.ws.policy, item, agent, null);
    const userOn = user === "on" || (user === null && found.some((p) => p.scope === "user" && p.enabled));
    if (!userOn) return "Pi can only turn a package off per repo";
  }
  return null;
}

const blockers = (ctx: Context, item: string, agents: string[]): RuleRef[] =>
  [...new Map(agents.flatMap((a) => {
    const e = explain(ctx.ws.policy, item, a, ctx.repo);
    return e.visible ? [] : e.decidedBy;
  }).map((r) => [r.id, r])).values()];

const reposKey = (t: Target) => JSON.stringify((JSON.parse(canonicalDef(t)) as unknown[])[0]);

// A deny or only set wider than this project: the toggle would only stack a rule it cannot outrank, so the rule must change where it is.
function blocked(ctx: Context, item: string, agent: string): string | null {
  const own = reposKey(cellTarget(ctx.repo));
  const wider = blockers(ctx, item, [agent]).filter((r) => reposKey(targetDef(ctx.ws.policy, r.to) ?? {}) !== own);
  return wider.length ? `blocked by ${listText(wider.map((r) => ruleName(ctx.ws, r)))}; change it there` : null;
}

const cellTarget = (repo: string | null, agents?: string[]): Target => ({ ...(repo ? { repos: repo } : {}), ...(agents ? { agents } : {}) });

function cell(ctx: Context, item: string, agent: string): Cell {
  const ro = (reason: string | null) => (ctx.viewOnly ? { reason: "view-only: another device" } : reason === null ? null : { reason });
  const p = ctx.ws.policy;
  const parsed = parseItemId(item)!;
  if (parsed.kind === "plugin" && !installedAnywhere(ctx.ws, parsed.name, agent)) {
    return { state: "n/a", readOnly: ro(`not installed for ${agentLabel(agent)}`), tracked: false };
  }
  if (isPluginGroup(item)) {
    const found = installs(ctx, item, agent);
    const live = found.map((e) => ctx.on[agent]?.get(e.id)).filter((v) => v !== undefined);
    if (live.some((v) => v.tracked)) return { state: "on", readOnly: ro("set by a tracked project file"), tracked: true };
    const decided = cellAt(p, item, agent, ctx.repo);
    const state: CellState = decided ?? (live.length ? "observed" : "unset");
    const lever = viaPluginLever(p, item, agent) ? leverReason(ctx, item, agent, found) : null;
    return { state, readOnly: ro(lever ?? blocked(ctx, item, agent)), tracked: false };
  }
  const by = parsed.kind === "skill" ? pluginSkills(ctx.inventory, agent, ctx.on[agent]).get(parsed.name) : undefined;
  if (by?.length) return { state: "plugin", readOnly: ro(`delivered by ${by.map((b) => b.label).join(", ")}`), tracked: false };
  const e = explain(p, item, agent, ctx.repo);
  return { state: e.visible ? "on" : e.decidedBy.length ? "off" : "unset", readOnly: ro(blocked(ctx, item, agent)), tracked: false };
}

const GROUP = { plugin: "plugin", source: "plugin", mcp: "mcp", skill: "skill" } as const;
const ORDER = ["plugin", "mcp", "skill"];

export async function grid(ws: Workspace, project: Project, device: string): Promise<Row[]> {
  const ctx = await context(ws, project, device);
  const managed = (item: string) => ws.agents.some((a) => {
    const e = explain(ws.policy, item, a, ctx.repo);
    return e.visible || e.decidedBy.length > 0;
  });
  const known = knownItems(ws);
  const items = new Set(expandItems(ws.policy, known).filter((i) => (parseItemId(i)?.kind ?? "bundle") in GROUP && managed(i)));
  for (const i of known) if (parseItemId(i)?.kind === "plugin" && ws.agents.some((a) => installs(ctx, i, a).length)) items.add(i);
  for (const p of ctx.inventory.plugins) {
    const alias = nativeSourceOf(p);
    if (alias) items.add(`source:${alias}`);
  }
  for (const a of ws.agents) for (const s of pluginSkills(ctx.inventory, a, ctx.on[a]).keys()) items.add(`skill:${s}`);
  const rows = [...items].map((item): Row => ({
    item, group: GROUP[parseItemId(item)!.kind as keyof typeof GROUP],
    cells: Object.fromEntries(ws.agents.map((a) => [a, cell(ctx, item, a)])),
  }));
  return rows.sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group) || a.item.localeCompare(b.item));
}

const ON: ReadonlySet<CellState> = new Set(["on", "observed", "plugin"]);

// The one rule that sets this cell, when revoking it moves every agent in the cell the way the toggle asks.
function revokable(p: Policy, item: string, target: Target, agents: string[], repo: string | null, turnOn: boolean): { rule: Rule; byId: boolean } | null {
  const want = canonicalDef(target);
  const here = (r: Rule) => r.items.includes(item) && canonicalDef(targetDef(p, r.to) ?? {}) === want;
  const hits = p.rules.filter((r) => here(r) && r.verb === (turnOn ? "deny" : "give"));
  if (hits.length !== 1) return null;
  const rule = hits[0]!;
  const byId = rule.items.length === 1;
  const rules = byId ? p.rules.filter((r) => r !== rule) : p.rules.map((r) => (here(r) ? { ...r, items: r.items.filter((i) => i !== item) } : r));
  const after = { ...p, rules };
  const moved = agents.every((a) => {
    const e = explain(after, item, a, repo);
    return turnOn ? e.visible || e.decidedBy.length === 0 : !e.visible;
  });
  return moved ? { rule, byId } : null;
}

// A repo the commands do not know yet goes by its checkout path, so the command registers a target for it.
export const repoArg = (ws: Workspace, project: Project) =>
  project.identity && project.path && !ws.repos.some((r) => key(r.identity) === key(project.identity!)) ? project.path : project.identity;

export async function toggle(ws: Workspace, project: Project, item: string, agents: string[]): Promise<Invocation | Refusal> {
  const ctx = await context(ws, project, ws.device.device);
  const have = agents.filter((a) => cell(ctx, item, a).state !== "n/a");
  if (have.length) agents = have;
  const cells = agents.map((a) => cell(ctx, item, a));
  const locked = cells.find((c) => c.readOnly)?.readOnly;
  if (locked) return { refused: true, reason: locked.reason };
  const turnOn = !cells.every((c) => ON.has(c.state));
  const all = ws.agents.length === new Set(agents).size && ws.agents.every((a) => agents.includes(a));
  const target = cellTarget(project.identity, all ? undefined : agents);
  const repo = repoArg(ws, project) ?? (all ? "*" : null);
  const scope = { ...(all ? {} : { agents: [...agents] }), ...(repo ? { repo } : {}) };
  const flags = [...(scope.agents ?? []).flatMap((a) => ["--agent", a]), ...(scope.repo ? ["--repo", scope.repo] : [])];
  const undo = revokable(ws.policy, item, target, agents, project.identity, turnOn);
  const stuck = turnOn && !undo ? blockers(ctx, item, agents) : [];
  if (stuck.length) {
    const names = (rs: RuleRef[]) => listText(rs.map((r) => ruleName(ws, r)));
    const wider = stuck.filter((r) => r.verb === "deny" && (targetDef(ws.policy, r.to)?.agents ?? ws.agents).some((a) => !agents.includes(a)));
    const reason = wider.length && !all ? `set for more agents by ${names(wider)}; use the row toggle ([a])` : `blocked by ${names(stuck)}; change it there`;
    return { refused: true, reason };
  }
  if (undo?.byId) {
    const id = undo.rule.id ?? ruleId(undo.rule);
    return { command: "revoke", item, ...scope, id, argv: ["revoke", "--id", id] };
  }
  const command = undo ? "revoke" : turnOn ? "give" : "deny";
  return { command, item, ...scope, argv: [command, item, ...flags] };
}
