import { DEFAULT_ACTIVE } from "../agents/registry.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { removeMcp, setMcpIgnore } from "../policy/edit.js";
import { parseItemId } from "../policy/types.js";
import { loadState } from "../state.js";
import { locate } from "../status.js";
import { ownedAt, ownedLocations } from "../surfaces.js";
import { noChange, propose } from "./change.js";
import { EVERYWHERE, checkAgents, explainAt, listText, note, scopesFor, usage, type Invocation } from "./common.js";

export type IgnoreMode = "ignore" | "unignore";

// ignore: capture skips the server for these agents, and render drops its ownership and leaves their entries in place.
// When no other agent sees the server anywhere, its entry goes too, even if the name was already on the list.
export function ignoreCommand(inv: Invocation, mode: IgnoreMode, item: string, agentsIn: string[] = []): Promise<Result> {
  return propose(inv, (ws) => {
    const parsed = parseItemId(item);
    if (parsed?.kind !== "mcp") return usage(`${mode} takes an MCP server as mcp:<name>.`);
    if (!agentsIn.length) return usage("Name an agent with --agent.");
    const bad = checkAgents(ws, agentsIn);
    if (bad) return bad;
    const name = parsed.name;
    const agents = [...new Set(agentsIn)];
    const label = listText(agents.map(agentLabel));
    const listOf = (a: string) => ws.policy.agents[a]?.mcp?.ignore ?? [];
    const ignore = mode === "ignore";
    const todo = agents.filter((a) => listOf(a).includes(name) !== ignore);
    const base = { op: mode, items: [] as string[], targets: [], targetAgents: agents };
    const already = () => `${item} is ${ignore ? "already" : "not"} on ${label}’s ignore list. Nothing was written`;
    const setLists = (text: string) => todo.reduce((acc, a) =>
      setMcpIgnore(acc, a, ignore ? [...listOf(a), name] : listOf(a).filter((n) => n !== name), DEFAULT_ACTIVE.includes(a)), text);
    const policyRows = (state: Effect["state"]): Effect[] => todo.map((a) => ({
      item, agent: a, scope: "everywhere", layer: "policy", before: ignore ? "captured" : "ignored", after: ignore ? "ignored" : "captured", state,
    }));
    const changed = (summary: string) => (r: Result): Result => ({ ...r, changed: [{ operation: mode, item, summary }, ...r.changed.slice(1)] });

    if (!ignore) {
      return {
        ...base, summary: `Stopped ignoring ${item} for ${label}`,
        edit: setLists, alreadyText: already, extraEffect: policyRows,
        decorate: (r) => changed(`Stopped ignoring ${item} for ${label}`)({
          ...r, unchanged: [note("not_targeted", "Other agents’ ignore lists")],
        }),
      };
    }

    const ignoring = ws.agents.filter((a) => agents.includes(a) || listOf(a).includes(name));
    const scopes = scopesFor(ws, [EVERYWHERE]);
    const users = ws.agents.filter((a) => !ignoring.includes(a) && scopes.some((s) => explainAt(ws.policy, item, a, s).visible));
    const defined = !!ws.policy.mcp[name];
    const drop = !users.length && defined;

    const state = loadState();
    const released = ownedLocations(state)
      .filter((loc) => ownedAt(state, loc)[name] !== undefined)
      .map((loc) => locate(ws.registry, ws.agents, ws.checkouts, loc))
      .filter((at) => at !== null && todo.includes(at.agent)) as { agent: string; scope: string }[];

    const rows = (state: Effect["state"]): Effect[] => [
      ...policyRows(state),
      ...released.map((at) => ({ item, agent: at.agent, scope: at.scope, layer: "config", before: "owned", after: "released", state })),
      ...(drop ? [{ item, agent: "all", scope: "everywhere", layer: "policy", before: "defined", after: "removed", state }] : []),
    ];

    const report = (out: Result): Result => {
      if (users.length && defined) {
        out.unchanged.push(note("still_used", `[mcp.${name}] in ${POLICY_FILE}. ${listText(users.map(agentLabel))} still ${users.length === 1 ? "uses" : "use"} ${item}`));
      }
      return out;
    };
    if (!todo.length && !drop) return report(noChange(ws, { ...base, summary: "" }, already()));

    const summary = todo.length ? `Ignored ${item} for ${label}${drop ? " and removed its entry" : ""}` : `Removed ${item}’s unused entry`;
    return {
      ...base, summary, confirm: released.length > 0 || drop,
      edit: (text) => (drop ? removeMcp(setLists(text), name) : setLists(text)),
      alreadyText: already, extraEffect: rows,
      decorate: (r) => {
        const out = changed(summary)(r);
        out.unchanged = [note("native_kept", `${label}’s own ${item} entries. ${NAME} leaves them in place`)];
        return report(out);
      },
    };
  });
}
