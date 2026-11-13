import { NAME, POLICY_FILE } from "../name.js";
import type { Change, Result } from "../output.js";
import { addRule, removeRule, ruleId, upsertTarget } from "../policy/edit.js";
import type { RuleRef } from "../policy/resolve.js";
import type { Rule, Target, Verb } from "../policy/types.js";
import { propose } from "./change.js";
import {
  canonicalDef, checkAgents, checkItem, closest, note, refused, resolveRepo, result, ruleName, ruleText, targetDef, targetLabel, unknown, usage,
  type Invocation, type Workspace,
} from "./common.js";

export interface TargetFlags {
  to?: string;
  agent?: string[];
  repo?: string[];
}

interface Resolved {
  to: string | Target;
  target: Target;
  label: string;
  register?: { name: string; repos: string }[];
}

// A command that writes a rule passes register, so a repo with no target gets one in the same edit.
export async function resolveTarget(ws: Workspace, f: TargetFlags, fallback?: string, register = false): Promise<Resolved | Result> {
  const inline = (f.agent?.length ?? 0) + (f.repo?.length ?? 0) > 0;
  if (f.to && inline) return usage("Use --to, or --agent and --repo, not both.");
  if (f.to) {
    const t = ws.policy.targets[f.to];
    if (!t) return unknown("target", f.to, closest(f.to, Object.keys(ws.policy.targets)));
    return { to: f.to, target: t, label: f.to };
  }
  if (!inline) {
    if (fallback) return { to: fallback, target: ws.policy.targets[fallback] ?? { repos: "*" }, label: fallback };
    return usage("Name a target with --to, --agent or --repo.");
  }
  const bad = checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const repos: string[] = [];
  const added: { name: string; repos: string }[] = [];
  for (const r of f.repo ?? []) {
    const ref = await resolveRepo(ws, r, { register, taken: added.map((a) => a.name) });
    if (!("identity" in ref)) return ref;
    repos.push(ref.identity);
    if (ref.register && !added.some((a) => a.repos === ref.register!.repos)) added.push(ref.register);
  }
  const target: Target = {};
  if (repos.length) target.repos = repos.length === 1 ? repos[0]! : [...new Set(repos)];
  if (f.agent?.length) target.agents = [...new Set(f.agent)];
  const registered = added.length ? { register: added } : {};
  for (const a of added) {
    const known = ws.repos.find((r) => r.identity === a.repos);
    if (known) known.names.unshift(a.name);
    else ws.repos.push({ identity: a.repos, names: [a.name] });
  }
  const named = [...Object.entries(ws.policy.targets), ...added.map((a): [string, Target] => [a.name, { repos: a.repos }])]
    .find(([, t]) => canonicalDef(t) === canonicalDef(target));
  if (named) return { to: named[0], target: named[1], label: named[0], ...registered };
  return { to: target, target, label: targetLabel(ws, target), ...registered };
}

// Writes the targets resolveTarget registered, and reports each under Changed ahead of the rule.
export const registerEdit = (t: Resolved, text: string) =>
  (t.register ?? []).reduce((acc, a) => upsertTarget(acc, a.name, { repos: a.repos }), text);

export const registerChanged = (t: Resolved): Change[] =>
  (t.register ?? []).map((a) => ({ operation: "target_add", item: "", summary: `Added target ${a.name} for ${a.repos}` }));

export const isResolved = (r: Resolved | Result): r is Resolved => "target" in r;

const refOf = (ws: Workspace, id: string): RuleRef | undefined => {
  const r = ws.policy.rules.find((x) => (x.id ?? ruleId(x)) === id);
  return r && { id, verb: r.verb, items: r.items, to: r.to };
};

type RuleVerb = Exclude<Verb, "use_plugin">;

const SUMMARY: Record<RuleVerb, (item: string, target: string) => string> = {
  give: (i, t) => `Gave ${i} to ${t}`,
  only: (i, t) => `Limited ${i} to ${t}`,
  deny: (i, t) => `Denied ${i} for ${t}`,
};

export async function usePlugin(item: string): Promise<Result> {
  return result("no_change", {
    unchanged: [note("deprecated", `use-plugin is deprecated: a plugin's copy of a skill now wins over ${NAME}'s link without a rule, and use_plugin rules do nothing. Nothing was written. To use ${NAME}'s copy of ${item} instead, deny the plugin that delivers it`)],
  });
}

export function ruleCommand(inv: Invocation, verb: RuleVerb, item: string, f: TargetFlags): Promise<Result> {
  return propose(inv, async (ws) => {
    const bad = checkItem(ws, item);
    if (bad) return bad;
    const t = await resolveTarget(ws, f, undefined, true);
    if (!isResolved(t)) return t;
    const rule: Rule = { verb, items: [item], to: t.to };
    let id = "";
    return {
      op: verb, summary: SUMMARY[verb](item, t.label), items: [item], targets: [t.target], targetAgents: t.target.agents, rule,
      edit: (text) => {
        const r = addRule(registerEdit(t, text), rule);
        id = r.id;
        return r.text;
      },
      alreadyText: () => {
        const ref = refOf(ws, id);
        return `${ref ? `Rule ${ruleName(ws, ref)}` : `Rule ${id}`} already says this. Nothing was written`;
      },
      noOpIfInvisible: verb === "deny",
      ...(t.register ? { decorate: (r: Result) => ({ ...r, changed: [...registerChanged(t), ...r.changed] }) } : {}),
    };
  });
}

function withoutItem(text: string, r: Rule, item: string): string {
  let out = removeRule(text, r.id ?? ruleId(r));
  const rest = r.items.filter((i) => i !== item);
  if (rest.length) out = addRule(out, { verb: r.verb, items: rest, to: r.to, ...(r.id ? { id: r.id } : {}) }).text;
  return out;
}

export function revoke(inv: Invocation, item: string | undefined, id: string | undefined, f: TargetFlags): Promise<Result> {
  return propose(inv, async (ws) => {
    if (id) {
      const r = ws.policy.rules.find((x) => (x.id ?? ruleId(x)) === id);
      if (!r) return unknown("rule", id, closest(id, ws.policy.rules.map((x) => x.id ?? ruleId(x))), `the rules in ${POLICY_FILE}`);
      const target = targetDef(ws.policy, r.to) ?? {};
      return {
        op: "revoke", summary: `Removed rule ${id} (${ruleText(ws, r)})`, items: r.items, targets: [target], targetAgents: target.agents,
        edit: (text) => removeRule(text, id),
      };
    }
    if (!item) return usage("Name an item, or a rule with --id.");
    const bad = checkItem(ws, item);
    if (bad) return bad;
    const t = await resolveTarget(ws, f);
    if (!isResolved(t)) return t;
    const want = canonicalDef(t.target);
    const hits = ws.policy.rules.filter((r) => r.items.includes(item) && canonicalDef(targetDef(ws.policy, r.to) ?? {}) === want);
    return {
      op: "revoke", summary: `Revoked ${item} from ${t.label}`, items: [item], targets: [t.target], targetAgents: t.target.agents,
      edit: (text) => hits.slice().reverse().reduce((acc, r) => withoutItem(acc, r, item), text),
      alreadyText: () => `No rule names ${item} at ${t.label}. Nothing was written`,
    };
  });
}

const splitList = (xs: string[] = []) => xs.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean);

export function targetCommand(inv: Invocation, mode: "add" | "edit", name: string, reposIn: string[] = [], agentsIn: string[] = []): Promise<Result> {
  return propose(inv, async (ws) => {
    const existing = ws.policy.targets[name];
    if (mode === "add" && existing) {
      return refused("target_exists", {
        effectNote: "None. The target already exists.", unchanged: `Target ${name} already exists in ${POLICY_FILE}`,
        needs: `Use ${NAME} target edit to change it`, next: `Run ${NAME} target edit ${name}`,
      });
    }
    if (mode === "edit" && !existing) return unknown("target", name, closest(name, Object.keys(ws.policy.targets)));
    const repos = splitList(reposIn);
    const agents = splitList(agentsIn);
    if (!reposIn.length && !agentsIn.length) return usage("Give --repos, --agents, or both.");
    const bad = checkAgents(ws, agents);
    if (bad) return bad;
    const ids: string[] = [];
    for (const r of repos) {
      const ref = await resolveRepo(ws, r, { lenient: true });
      if (!("identity" in ref)) return ref;
      ids.push(ref.identity);
    }
    const target: Target = mode === "edit" ? { ...existing } : {};
    if (reposIn.length) {
      delete target.repos;
      if (ids.length) target.repos = ids.length === 1 ? ids[0]! : [...new Set(ids)];
    }
    if (agentsIn.length) {
      delete target.agents;
      if (agents.length) target.agents = [...new Set(agents)];
    }
    const users = ws.policy.rules.filter((r) => r.to === name);
    return {
      op: `target_${mode}`, summary: `${mode === "add" ? "Added" : "Changed"} target ${name} to ${targetLabel(ws, target)}`,
      items: users.flatMap((r) => r.items), targets: users.length ? [existing ?? {}, target] : [],
      edit: (text) => upsertTarget(text, name, target),
      alreadyText: () => `Target ${name} already has that definition. Nothing was written`,
    };
  });
}
