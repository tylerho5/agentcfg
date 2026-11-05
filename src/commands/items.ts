import { NAME, POLICY_FILE } from "../name.js";
import type { Result } from "../output.js";
import { addRule, removeRule, ruleId, upsertTarget } from "../policy/edit.js";
import type { RuleRef } from "../policy/resolve.js";
import { parseItemId, type Rule, type Target, type Verb } from "../policy/types.js";
import { propose } from "./change.js";
import {
  canonicalDef, checkAgents, checkItem, closest, pluginFor, refused, resolveRepo, ruleName, ruleText, targetDef, targetLabel, unknown, usage,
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
}

export function resolveTarget(ws: Workspace, f: TargetFlags, fallback?: string): Resolved | Result {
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
  for (const r of f.repo ?? []) {
    const id = resolveRepo(ws, r);
    if (typeof id !== "string") return id;
    repos.push(id);
  }
  const target: Target = {};
  if (repos.length) target.repos = repos.length === 1 ? repos[0]! : [...new Set(repos)];
  if (f.agent?.length) target.agents = [...new Set(f.agent)];
  const named = Object.entries(ws.policy.targets).find(([, t]) => canonicalDef(t) === canonicalDef(target));
  if (named) return { to: named[0], target: named[1], label: named[0] };
  return { to: target, target, label: targetLabel(ws, target) };
}

export const isResolved = (r: Resolved | Result): r is Resolved => "target" in r;

const refOf = (ws: Workspace, id: string): RuleRef | undefined => {
  const r = ws.policy.rules.find((x) => (x.id ?? ruleId(x)) === id);
  return r && { id, verb: r.verb, items: r.items, to: r.to };
};

const SUMMARY: Record<Verb, (item: string, target: string) => string> = {
  give: (i, t) => `Gave ${i} to ${t}`,
  only: (i, t) => `Limited ${i} to ${t}`,
  deny: (i, t) => `Denied ${i} for ${t}`,
  use_plugin: (i, t) => `Set ${i} to use the plugin copy for ${t}`,
};

// A2: use-plugin selects a plugin's copy of a skill. The qualified id names the plugin; the rule names the skill.
function pluginRequest(ws: Workspace, raw: string): { item: string; plugin: string } | ReturnType<typeof refused> {
  const qualified = /^skill:[^:]+:(.+)$/.exec(raw);
  const item = qualified ? `skill:${qualified[1]}` : raw;
  if (parseItemId(item)?.kind !== "skill") {
    return refused("plugin_missing", {
      effectNote: "None. This item has no plugin copy.",
      unchanged: `use-plugin needs a skill. ${raw} is not one`,
      needs: "Name a skill with skill:<name>", next: "Retry with skill:<name>",
    });
  }
  const plugin = pluginFor(ws, item);
  if (!plugin) {
    return refused("plugin_missing", {
      effectNote: "None. No plugin provides it.",
      unchanged: `No [external] plugin entry provides ${item}. A use_plugin rule would hide the copy with nothing replacing it`,
      needs: "Install the plugin that provides it, or give the skill instead",
      next: `Run ${NAME} explain ${item} to see what selects it`,
    });
  }
  return { item, plugin };
}

export function ruleCommand(inv: Invocation, verb: Verb, item: string, f: TargetFlags): Promise<Result> {
  return propose(inv, (ws) => {
    const plugin = verb === "use_plugin" ? pluginRequest(ws, item) : null;
    if (plugin && "status" in plugin) return plugin;
    const wanted = plugin ? plugin.item : item;
    const bad = plugin ? null : checkItem(ws, wanted);
    if (bad) return bad;
    const t = resolveTarget(ws, f);
    if (!isResolved(t)) return t;
    const rule: Rule = { verb, items: [wanted], to: t.to };
    let id = "";
    return {
      op: verb, summary: SUMMARY[verb](wanted, t.label), items: [wanted], targets: [t.target], targetAgents: t.target.agents, rule,
      ...(plugin ? { plugin: plugin.plugin } : {}),
      edit: (text) => {
        const r = addRule(text, rule);
        id = r.id;
        return r.text;
      },
      alreadyText: () => {
        const ref = refOf(ws, id);
        return `${ref ? `Rule ${ruleName(ws, ref)}` : `Rule ${id}`} already says this. Nothing was written`;
      },
      noOpIfInvisible: verb === "deny",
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
  return propose(inv, (ws) => {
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
    const t = resolveTarget(ws, f);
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
  return propose(inv, (ws) => {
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
      const id = resolveRepo(ws, r, true);
      if (typeof id !== "string") return id;
      ids.push(id);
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
