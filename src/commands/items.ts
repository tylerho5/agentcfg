import { NAME, POLICY_FILE } from "../name.js";
import type { Result } from "../output.js";
import { setGroup, setReach, writeSource } from "../policy/edit.js";
import { deny, everywhere, give, holdsTarget, nowhere, only, sameReach, withinTarget, type Target } from "../policy/reach.js";
import { entryName, entryRef, entryText, sourceReaches, sourcesOf } from "../policy/resolve.js";
import { parseItemId, type Policy, type Reach, type SourceFields, type Verb } from "../policy/types.js";
import { propose, type Proposal } from "./change.js";
import {
  EVERYWHERE, checkAgents, checkItem, closest, explainAt, listText, refused, resolveRepo, scopesFor, targetLabel, unknown, usage,
  type Invocation, type Workspace,
} from "./common.js";

export interface TargetFlags {
  agent?: string[];
  repo?: string[];
}

interface Resolved {
  target: Target;
  label: string;
}

// --agent and --repo name the target; each one left out means every agent or every scope.
export async function resolveTarget(ws: Workspace, f: TargetFlags): Promise<Resolved | Result> {
  const bad = checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const repos: string[] = [];
  for (const r of f.repo ?? []) {
    const ref = await resolveRepo(ws, r);
    if (!("identity" in ref)) return ref;
    if (!repos.includes(ref.identity)) repos.push(ref.identity);
  }
  const target: Target = { agents: f.agent?.length ? [...new Set(f.agent)] : null, repos: repos.length ? repos : null };
  return { target, label: targetLabel(ws, target) };
}

export const isResolved = (r: Resolved | Result): r is Resolved => "target" in r;

const OPS = { give, deny, only } as const;

const SUMMARY: Record<Verb, (item: string, target: string) => string> = {
  give: (i, t) => `Gave ${i} to ${t}`,
  only: (i, t) => `Limited ${i} to ${t}`,
  deny: (i, t) => `Denied ${i} for ${t}`,
};

const fieldsOf = ({ skills: _skills, ...fields }: Policy["sources"][string]): SourceFields => fields;

// Flat sources that deliver this skill somewhere in the target. Their skills follow the source's reach.
function deliveringSources(ws: Workspace, name: string, t: Target): string[] {
  const agents = t.agents ?? ws.agents;
  const scopes = scopesFor(ws, [t]);
  return sourcesOf(ws.policy, name).filter((alias) =>
    agents.some((a) => ws.policy.sources[alias]!.modes[a] !== "native" && scopes.some((s) => sourceReaches(ws.policy, alias, name, a, s.repo))));
}

const isEverywhere = (t: Target) => t.agents === null && t.repos === null;

// Deny and only change a source's own skill only through the source's exclude list, which holds everywhere at once.
function refuseSourceSkill(verb: Verb, item: string, alias: string): Result {
  return refused("source_skill", {
    effectNote: "None. A source's skills follow the source.",
    unchanged: `${POLICY_FILE} and harness files. ${item} comes from source:${alias}, and a source's skills follow its reach`,
    needs: `Change source:${alias}, or ${verb === "give" ? "give" : "deny"} ${item} everywhere to ${verb === "give" ? "take it off" : "put it on"} the source's exclude list`,
    next: `Run ${NAME} ${verb === "give" ? "give" : "deny"} ${item}, or edit [sources.${alias}]`,
  });
}

const setExclude = (ws: Workspace, aliases: string[], name: string, on: boolean) => (text: string) =>
  aliases.reduce((acc, a) => {
    const def = fieldsOf(ws.policy.sources[a]!);
    const exclude = on ? [...new Set([...def.exclude, name])] : def.exclude.filter((x) => x !== name);
    return writeSource(acc, a, { ...def, exclude });
  }, text);

// A source skill reaches where its own entry or a source that keeps it reaches. A give takes the skill off the exclude
// list of each source that reaches only inside the target, then widens the skill's own entry by whatever is left.
function giveSourceSkill(
  ws: Workspace, base: Omit<Proposal, "edit">, item: string, name: string, t: Target, label: string, from: string[], before: Reach | undefined,
): Proposal {
  const { groups, sources, reach } = ws.policy;
  const restore = from.filter((a) => sources[a]!.exclude.includes(name) && withinTarget(reach[`source:${a}`], t, groups));
  const keeps = from.filter((a) => restore.includes(a) || !sources[a]!.exclude.includes(name));
  const covered = holdsTarget(before, t, groups) || keeps.some((a) => holdsTarget(reach[`source:${a}`], t, groups));
  const own = covered ? before : give(before, t, groups);
  const parts = [
    ...(restore.length ? [`Restored ${item} to ${listText(restore.map((a) => `source:${a}`))}`] : []),
    ...(own && !sameReach(own, before) ? [SUMMARY.give(item, label)] : []),
  ];
  return {
    ...base, entry: own && !sameReach(own, before) ? item : undefined,
    summary: parts.join("; ") || SUMMARY.give(item, label),
    edit: (text: string) => {
      const out = setExclude(ws, restore, name, false)(text);
      return own && !sameReach(own, before) ? setReach(out, item, own) : out;
    },
    alreadyText: () => `${item} already reaches ${label} through its entry or its source, so this give changes nothing. Nothing was written`,
  };
}

const isRetired = (ws: Workspace, item: string) => {
  const parsed = parseItemId(item);
  return parsed?.kind === "skill" && ws.policy.skills[parsed.name]?.lifecycle === "retired";
};

const retiredRefusal = (item: string): Result =>
  refused("item_retired", {
    effectNote: "None. The skill is retired.",
    unchanged: `${POLICY_FILE} [skills] retires ${item}. ${NAME} wrote nothing`,
    needs: "Give the skill a lifecycle that is not retired", next: `Update the [skills] entry in ${POLICY_FILE}, then retry`,
  });

export function reachCommand(inv: Invocation, verb: Verb, item: string, f: TargetFlags): Promise<Result> {
  return propose(inv, async (ws) => {
    const bad = checkItem(ws, item);
    if (bad) return bad;
    const t = await resolveTarget(ws, f);
    if (!isResolved(t)) return t;
    const parsed = parseItemId(item)!;
    if (isRetired(ws, item)) return retiredRefusal(item);
    const before = ws.policy.reach[item];
    const base = {
      op: verb, summary: SUMMARY[verb](item, t.label), items: [item], targets: [t.target], targetAgents: t.target.agents ?? undefined,
      ask: { verb, items: [item] }, noOpIfNoEffect: true, entry: item,
    };
    if (parsed.kind === "skill") {
      const library = ws.library.has(parsed.name);
      const from = verb === "deny" ? deliveringSources(ws, parsed.name, t.target) : library ? [] : sourcesOf(ws.policy, parsed.name);
      if (from.length && verb === "give") return giveSourceSkill(ws, base, item, parsed.name, t.target, t.label, from, before);
      if (from.length) {
        if (verb === "only" || !isEverywhere(t.target)) return refuseSourceSkill(verb, item, from[0]!);
        const own = before && deny(before, t.target, ws.policy.groups);
        return {
          ...base, entry: undefined,
          summary: `Excluded ${item} from ${listText(from.map((a) => `source:${a}`))}`,
          edit: (text: string) => {
            const out = setExclude(ws, from, parsed.name, true)(text);
            return own && !sameReach(own, before) ? setReach(out, item, own) : out;
          },
        };
      }
    }
    // An unmanaged plugin is on as the agent has it, so denying one cell keeps it on everywhere else.
    const from = !before && verb === "deny" ? everywhere() : before;
    const next: Reach = verb === "only" && !from ? give(undefined, t.target) : OPS[verb](from, t.target, ws.policy.groups);
    if (!before && verb === "deny") {
      const live = ws.agents.some((a) => scopesFor(ws, [t.target]).some((s) => explainAt(ws.policy, item, a, s).observed));
      if (!live) return { ...base, edit: (text: string) => text, alreadyText: () => `No entry gives ${item}, so there is nothing to deny. Nothing was written` };
    }
    const split = !before?.on && next.on;
    return {
      ...base,
      ...(split ? { summary: `${base.summary}; ${entryName(entryRef(item)!)} needs two rectangles, so it now lists them under on` } : {}),
      edit: (text: string) => (sameReach(next, before) ? text : setReach(text, item, next)),
      alreadyText: () => `${entryText(ws.policy, entryRef(item)!)}, so this ${verb} changes nothing. Nothing was written`,
    };
  });
}

// Removes the item's entry, which leaves it unmanaged. For an MCP server or a source the entry is its definition.
export function revoke(inv: Invocation, item: string): Promise<Result> {
  return propose(inv, async (ws) => {
    const bad = checkItem(ws, item);
    if (bad) return bad;
    if (isRetired(ws, item)) return retiredRefusal(item);
    const ref = entryRef(item)!;
    const before = ws.policy.reach[item];
    const definition = ref.table === "mcp" || ref.table === "sources";
    // For a skill, agents = [] resolves the same as no entry, so an entry that carries settings keeps them.
    const settings = ref.table === "skills" ? Object.keys(ws.policy.skills[ref.key] ?? {}) : [];
    if (settings.length) {
      const off = nowhere();
      return {
        op: "revoke", summary: `Set ${entryName(ref)} to reach no agent, keeping its ${listText(settings)}`, items: [item], targets: [EVERYWHERE],
        entry: item,
        edit: (text) => (before && sameReach(off, before) ? text : setReach(text, item, off)),
        alreadyText: () => `${entryText(ws.policy, ref)}, so this revoke changes nothing. Nothing was written`,
      };
    }
    return {
      op: "revoke", summary: `Removed ${entryName(ref)}${definition ? ", its definition with it" : ""}`, items: [item], targets: [EVERYWHERE],
      confirm: definition, entry: item,
      edit: (text) => (before ? setReach(text, item, null) : text),
      alreadyText: () => `${item} has no entry in ${POLICY_FILE}. Nothing was written`,
    };
  });
}

const splitList = (xs: string[] = []) => xs.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean);

// A [groups] entry: a named set of repo identities and globs that entries can name in repos.
export function groupCommand(inv: Invocation, mode: "add" | "edit" | "remove", name: string, reposIn: string[] = []): Promise<Result> {
  return propose(inv, async (ws) => {
    const existing = ws.policy.groups[name];
    if (mode === "add" && existing) {
      return refused("group_exists", {
        effectNote: "None. The group already exists.", unchanged: `Group ${name} already exists in ${POLICY_FILE}`,
        needs: `Use ${NAME} group edit to change it`, next: `Run ${NAME} group edit ${name}`,
      });
    }
    if (mode !== "add" && !existing) return unknown("group", name, closest(name, Object.keys(ws.policy.groups)));
    const users = Object.keys(ws.policy.reach).filter((i) => JSON.stringify(ws.policy.reach[i]).includes(JSON.stringify(name)));
    if (mode === "remove") {
      if (users.length) {
        return refused("group_in_use", {
          effectNote: "None. Entries still name the group.", unchanged: `${listText(users)} name group ${name}`,
          needs: "Take the group out of those entries first", next: `Edit those entries, then run ${NAME} group remove ${name}`,
        });
      }
      return { op: "group_remove", summary: `Removed group ${name}`, items: [], targets: [], edit: (text) => setGroup(text, name, null) };
    }
    const repos: string[] = [];
    for (const r of splitList(reposIn)) {
      const ref = await resolveRepo(ws, r, { lenient: true });
      if (!("identity" in ref)) return ref;
      if (ref.identity === "user" || ws.policy.groups[ref.identity]) return usage(`A group holds repos; ${ref.identity} is not one.`);
      if (!repos.includes(ref.identity)) repos.push(ref.identity);
    }
    if (!repos.length) return usage("Give --repos with at least one repo.");
    return {
      op: `group_${mode}`, summary: `${mode === "add" ? "Added" : "Changed"} group ${name} to ${listText(repos)}`,
      items: users, targets: users.length ? [{ agents: null, repos: [...(existing ?? []), ...repos] }] : [],
      edit: (text) => setGroup(text, name, repos),
      alreadyText: () => `Group ${name} already has those repos. Nothing was written`,
    };
  });
}
