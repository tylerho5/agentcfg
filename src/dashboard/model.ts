import { basename } from "node:path";
import { checkoutAt, type Checkout } from "../device.js";
import { knownItems, seenRepos, type Workspace } from "../commands/common.js";
import { shipsFor } from "../ships.js";
import { normalizeRemote } from "../identity.js";
import { installsOf, nativeSourceOf, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { agentLabel } from "../output.js";
import { expandItems, explain, literalRepos, repoChoice, sourceMode, type RepoChoice } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";
import { cellAt, pluginsAt, pluginSkills, type PluginState } from "../render/plugin-state.js";

export type CellState = "on" | "off" | "repo" | "unset" | "plugin" | "observed" | "n/a";
// ships: the project's repo ships the item for this agent, so a toggle cycles on (yours), repo (the repo's copy), off.
export interface Cell { state: CellState; readOnly: null | { reason: string }; tracked: boolean; ships?: true }
export interface Row { item: string; group: "plugin" | "mcp" | "hook" | "skill"; cells: Record<string, Cell> }
// identity null is user scope
export interface Project { name: string; identity: string | null; path: string | null }

// What the UI runs for a toggle: reachCommand(inv, command, item, flags), which edits the item's entry.
export interface Invocation {
  command: "give" | "deny";
  item: string;
  agents?: string[];
  repo?: string;
  repoCopy?: true;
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
  for (const [name, repos] of Object.entries(ws.policy.groups)) {
    const ids = repos.filter((r) => !r.includes("*"));
    for (const r of ids) {
      const p = add(r);
      if (ids.length === 1) p.name ??= name;
    }
  }
  for (const r of literalRepos(ws.policy)) add(r);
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
  // The skill and MCP items the project's repo ships, by agent.
  ships: Record<string, Set<string>>;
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
  const repo = project.identity;
  const ships = Object.fromEntries(await Promise.all(ws.agents.map(async (a) =>
    [a, repo ? await shipsFor(ws.registry[a]!, a, repo, checkout ? [checkout] : [], inventory.external) : new Set<string>()] as const)));
  return { ws, repo, inventory, on, viewOnly, ships };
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

const CHOICE_STATE: Record<RepoChoice, CellState> = { subscribe: "repo", override: "on", disable: "off" };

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
    return { state, readOnly: ro(lever), tracked: false };
  }
  const by = parsed.kind === "skill" ? pluginSkills(ctx.inventory, agent, ctx.on[agent]).get(parsed.name) : undefined;
  if (by?.length) return { state: "plugin", readOnly: ro(`delivered by ${by.map((b) => b.label).join(", ")}`), tracked: false };
  const e = explain(p, item, agent, ctx.repo);
  const choice = ctx.repo && ctx.ships[agent]?.has(item) ? repoChoice(p, item, agent, ctx.repo, true) : null;
  if (choice) return { state: CHOICE_STATE[choice], readOnly: ro(null), tracked: false, ships: true };
  return { state: e.visible ? "on" : e.entry ? "off" : "unset", readOnly: ro(e.retired ? "retired" : null), tracked: false };
}

const GROUP = { plugin: "plugin", source: "plugin", mcp: "mcp", hook: "hook", skill: "skill" } as const;
const ORDER = ["plugin", "mcp", "hook", "skill"];

export async function grid(ws: Workspace, project: Project, device: string): Promise<Row[]> {
  const ctx = await context(ws, project, device);
  const managed = (item: string) => ws.agents.some((a) => {
    const e = explain(ws.policy, item, a, ctx.repo);
    return e.visible || e.entry !== null;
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

// A repo the commands do not know yet goes by its checkout path, which the command resolves to its identity.
export const repoArg = (ws: Workspace, project: Project) =>
  project.identity && project.path && !ws.repos.some((r) => key(r.identity) === key(project.identity!)) ? project.path : project.identity;

// A cell in a repo that ships the item cycles on, repo, off; an item only repos ship has no copy of yours, so repo, off.
// A row with such cells follows them, and goes to the start of the cycle when they differ. Other cells switch on and off.
function nextState(p: Policy, item: string, cells: Cell[]): "on" | "repo" | "off" {
  const shipping = cells.filter((c) => c.ships);
  const same = shipping.every((c) => c.state === shipping[0]?.state) ? shipping[0]?.state : null;
  if (shipping.length) {
    if (p.repoOnly?.includes(item)) return same === "repo" ? "off" : "repo";
    return same === "on" ? "repo" : same === "repo" ? "off" : "on";
  }
  return cells.every((c) => ON.has(c.state)) ? "off" : "on";
}

export async function toggle(ws: Workspace, project: Project, item: string, agents: string[]): Promise<Invocation | Refusal> {
  const ctx = await context(ws, project, ws.device.device);
  const have = agents.filter((a) => cell(ctx, item, a).state !== "n/a");
  if (have.length) agents = have;
  const cells = agents.map((a) => cell(ctx, item, a));
  const locked = cells.find((c) => c.readOnly)?.readOnly;
  if (locked) return { refused: true, reason: locked.reason };
  const next = nextState(ws.policy, item, cells);
  const all = ws.agents.length === new Set(agents).size && ws.agents.every((a) => agents.includes(a));
  // User scope stands for every scope, as the user-scope column always has.
  const repo = repoArg(ws, project);
  const scope = { ...(all ? {} : { agents: [...agents] }), ...(repo ? { repo } : {}) };
  const flags = [...(scope.agents ?? []).flatMap((a) => ["--agent", a]), ...(scope.repo ? ["--repo", scope.repo] : [])];
  const command = next === "off" ? "deny" : "give";
  // An item only repos ship is the repo's copy wherever its entry reaches, so a plain give turns it to repo.
  const copy = next === "repo" && !ws.policy.repoOnly?.includes(item) ? { repoCopy: true as const } : {};
  return { command, item, ...scope, ...copy, argv: [command, item, ...flags, ...(copy.repoCopy ? ["--repo-copy"] : [])] };
}
