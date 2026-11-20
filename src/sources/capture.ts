import { readFileSync } from "node:fs";
import { builtinAgents, type AgentDef, type Env, type PluginToggleLever } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { installsOf, type DeviceInventory } from "../inventory.js";
import { NAME, POLICY_FILE } from "../name.js";
import { agentLabel, type Change, type Effect, type NeedsYou } from "../output.js";
import { addRule, removeRule, ruleId } from "../policy/edit.js";
import { effective, explain, sourceMode, type RuleRef } from "../policy/resolve.js";
import type { Policy, Rule } from "../policy/types.js";
import { PLUGIN_KEY, pluginValue, readOwned, readPrior, readWrote, type PluginWant } from "../render/overrides.js";
import type { State } from "../state.js";
import { pinTree } from "./cache.js";
import { nativeReadable, observeNative, pluginName } from "./native.js";

const OWNED = /^native:([^:]+):([^:]+)$/;

const pluginOf = (key: string) => key.split("@")[0]!;

function ownedKey(state: State, key: string): { key: string; enabled: boolean } | null {
  try {
    const v = JSON.parse(state.keys[key]!) as { key?: unknown; enabled?: unknown };
    return typeof v.key === "string" ? { key: v.key, enabled: v.enabled !== false } : null;
  } catch {
    return null;
  }
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// An in-agent switch-off of an install agentcfg owns becomes a deny rule for that agent, and an in-agent
// switch of a user-scope plugin a rule manages becomes a rule for that agent.
export function captureNative(
  text: string, policy: Policy, state: State, env: Env = process.env, inventory?: DeviceInventory,
): { text: string; changes: Change[]; effects: Effect[]; needsYou: NeedsYou[] } {
  const defs = builtinAgents(env);
  const changes: Change[] = [];
  const effects: Effect[] = [];
  const needsYou: NeedsYou[] = [];
  for (const k of Object.keys(state.keys).sort()) {
    const m = OWNED.exec(k);
    if (!m) continue;
    const [, alias, agent] = m as unknown as [string, string, string];
    const lever = defs[agent]?.nativeInstall;
    const own = ownedKey(state, k);
    if (!lever || !own || !policy.sources[alias]) continue;
    if (sourceMode(policy, alias, agent) !== "native" || !explain(policy, `source:${alias}`, agent, null).visible) continue;

    if (!nativeReadable(lever)) continue;
    const seen = observeNative(lever, own.key);
    if (!own.enabled || (seen.present && seen.enabled)) continue;
    text = addRule(text, { verb: "deny", items: [`source:${alias}`], to: { agents: [agent] } }).text;
    if (seen.present) state.keys[k] = JSON.stringify({ ...JSON.parse(state.keys[k]!), enabled: false });
    else delete state.keys[k];
    const item = `source:${alias}`;
    changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-off of ${item} as a deny rule` });
    effects.push({ item, agent, scope: "user", layer: "policy", before: "given", after: "denied", state: "applied" });
  }
  if (inventory) text = capturePlugins(text, policy, state, inventory, defs, changes, effects, needsYou);
  return { text, changes, effects, needsYou };
}

// Only a value agentcfg wrote (a recorded prior) counts as changed; anything else may be a rule not rendered yet.
function capturePlugins(
  text: string, policy: Policy, state: State, inventory: DeviceInventory, defs: Record<string, AgentDef>,
  changes: Change[], effects: Effect[], needsYou: NeedsYou[],
): string {
  for (const [agent, def] of Object.entries(defs).sort(([a], [b]) => a.localeCompare(b))) {
    const lever = def.pluginToggle;
    const file = lever ? readText(expandHome(lever.user)) : null;
    if (!lever || file === null) continue;
    const entries = inventory.plugins.filter((p) => p.agent === agent);
    const eff = effective(policy, agent, null).plugins;
    for (const name of [...eff.on, ...eff.off]) {
      const hits = installsOf(entries, name);
      if (hits === "ambiguous") continue;
      const on = eff.on.includes(name);
      const flipped = hits.some((p) => {
        const prior = p.scope === "user" ? readPrior(state, agent, p.id) : null;
        const now = pluginValue(lever.kind, file, p.id, false);
        return prior !== null && typeof now === "boolean" && now !== prior.wrote && now !== on;
      });
      if (!flipped) continue;
      const item = `plugin:${name}`;
      const next = choose(text, policy, item, agent, !on);
      if ("blocker" in next) {
        const where = ruleWhere(text, policy, next.blocker);
        needsYou.push({
          reason_code: "capture_blocked", agent, scope: "user",
          action: `${agentLabel(agent)} switched ${item} ${on ? "off" : "on"}, but ${where} keeps it ${on ? "on" : "off"} for ${agentLabel(agent)}; ${NAME} will switch it back. Change that rule to keep the change.`,
        });
        continue;
      }
      ({ text, policy } = next);
      changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-${on ? "off" : "on"} of ${item} as a ${on ? "deny" : "give"} rule` });
      effects.push({ item, agent, scope: "user", layer: "policy", before: on ? "given" : "denied", after: on ? "denied" : "given", state: "applied" });
    }
  }
  return text;
}

// Revokes an opposite rule for this agent alone, else adds one; returns the deciding rule when neither settles the cell.
function choose(text: string, policy: Policy, item: string, agent: string, on: boolean): { text: string; policy: Policy } | { blocker: RuleRef } {
  const verb = on ? "give" : "deny";
  const settles = (p: Policy) => {
    const e = explain(p, item, agent, null);
    return !e.observed && e.visible === on;
  };
  const opposite = policy.rules.find((r) => {
    const t = typeof r.to === "string" ? policy.targets[r.to] : r.to;
    return r.verb === (on ? "deny" : "give") && r.items.length === 1 && r.items[0] === item &&
      t?.agents?.length === 1 && t.agents[0] === agent && (t.repos === undefined || t.repos === "*");
  });
  let rules = policy.rules;
  if (opposite) {
    rules = rules.filter((r) => r !== opposite);
    if (settles({ ...policy, rules })) return { text: removeRule(text, opposite.id ?? ruleId(opposite)), policy: { ...policy, rules } };
  }
  const rule: Rule = { verb, items: [item], to: { agents: [agent] } };
  const next = { ...policy, rules: [...rules, rule] };
  if (!settles(next)) {
    const by = explain(next, item, agent, null).decidedBy;
    return { blocker: by.find((r) => r.verb !== verb) ?? by[0]! };
  }
  if (opposite) text = removeRule(text, opposite.id ?? ruleId(opposite));
  return { text: addRule(text, rule).text, policy: next };
}

function ruleWhere(text: string, policy: Policy, ref: RuleRef): string {
  const index = policy.rules.findIndex((r) => (r.id ?? ruleId(r)) === ref.id);
  const headers = text.split("\n").flatMap((l, i) => (/^\s*\[\[\s*rule\s*\]\]/.test(l) ? [i + 1] : []));
  const at = index >= 0 && headers[index] ? `${POLICY_FILE}:${headers[index]}` : `${POLICY_FILE} rule ${ref.id}`;
  const to = typeof ref.to === "string" ? ref.to : [ref.to.agents?.length ? ref.to.agents.join(", ") : "every agent", ref.to.repos === undefined || ref.to.repos === "*" ? "" : [ref.to.repos].flat().join(", ")].filter(Boolean).join(" in ");
  return `rule ${at} (${ref.verb} ${ref.items.join(", ")} to ${to})`;
}

// Codex keeps checkout entries in a hashed region, so a change there already goes under Needs you as a hand edit.
export function changedInCheckout(state: State, lever: PluginToggleLever["kind"], file: string, want: PluginWant[]): string[] {
  const text = lever === "codex-plugins" ? null : readText(file);
  if (text === null) return [];
  const owned = readOwned(state, file, PLUGIN_KEY[lever]);
  const wrote = readWrote(state, file);
  return want.filter((w) => {
    const now = owned.includes(w.id) && w.id in wrote ? pluginValue(lever, text, w.id, true) : undefined;
    return now !== undefined && now !== wrote[w.id] && now !== w.on;
  }).map((w) => w.id);
}

export interface SourcePlugins {
  // per agent, plugin names agentcfg installs there itself
  managed: Record<string, string[]>;
  // plugin name -> aliases of the sources that plugin is a copy of
  aliases: Record<string, string[]>;
}

// Identity is the plugin name, so name@claude-plugins-official and name@agentcfg-<alias> are one plugin.
export function sourcePlugins(policy: Policy, state: State, env: Env = process.env): SourcePlugins {
  const levers = Object.fromEntries(Object.values(builtinAgents(env)).flatMap((d) =>
    d.nativeInstall && d.nativeInstall.kind !== "pi-package" ? [[d.id, d.nativeInstall]] : []));
  const managed: Record<string, Set<string>> = {};
  const aliases: Record<string, Set<string>> = {};
  const add = (m: Record<string, Set<string>>, k: string, v: string) => (m[k] ??= new Set()).add(v);
  for (const [alias, def] of Object.entries(policy.sources)) {
    for (const [agent, key] of Object.entries(def.native)) {
      if (!levers[agent]) continue;
      add(aliases, pluginOf(key), alias);
      if (sourceMode(policy, alias, agent) === "native") add(managed, agent, pluginOf(key));
    }
    for (const lever of Object.values(levers)) {
      const name = pluginName(lever, pinTree(alias, def.pin), alias);
      if (name) add(aliases, name, alias);
    }
  }
  for (const k of Object.keys(state.keys)) {
    const [, alias, agent] = OWNED.exec(k) ?? [];
    const own = alias && agent && levers[agent] ? ownedKey(state, k) : null;
    if (!own) continue;
    add(managed, agent!, pluginOf(own.key));
    if (policy.sources[alias!]) add(aliases, pluginOf(own.key), alias!);
  }
  const sorted = (m: Record<string, Set<string>>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, [...v].sort()]));
  return { managed: sorted(managed), aliases: sorted(aliases) };
}
