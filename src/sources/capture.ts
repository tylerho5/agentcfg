import { readFileSync } from "node:fs";
import { builtinAgents, type AgentDef, type Env, type PluginToggleLever } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { installsOf, type DeviceInventory } from "../inventory.js";
import { agentLabel, type Change, type Effect } from "../output.js";
import { addRule, removeRule, ruleId } from "../policy/edit.js";
import { effective, explain, sourceMode } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import { PLUGIN_KEY, pluginValue, readOwned, readPrior, readWrote, type PluginWant } from "../render/overrides.js";
import type { State } from "../state.js";
import { observeNative } from "./native.js";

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
): { text: string; changes: Change[]; effects: Effect[] } {
  const defs = builtinAgents(env);
  const changes: Change[] = [];
  const effects: Effect[] = [];
  for (const k of Object.keys(state.keys).sort()) {
    const m = OWNED.exec(k);
    if (!m) continue;
    const [, alias, agent] = m as unknown as [string, string, string];
    const lever = defs[agent]?.nativeInstall;
    const own = ownedKey(state, k);
    if (!lever || !own || !policy.sources[alias]) continue;
    if (sourceMode(policy, alias, agent) !== "native" || !explain(policy, `source:${alias}`, agent, null).visible) continue;

    const seen = observeNative(lever, own.key);
    if (!own.enabled || (seen.present && seen.enabled)) continue;
    text = addRule(text, { verb: "deny", items: [`source:${alias}`], to: { agents: [agent] } }).text;
    if (seen.present) state.keys[k] = JSON.stringify({ ...JSON.parse(state.keys[k]!), enabled: false });
    else delete state.keys[k];
    const item = `source:${alias}`;
    changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-off of ${item} as a deny rule` });
    effects.push({ item, agent, scope: "user", layer: "policy", before: "given", after: "denied", state: "applied" });
  }
  if (inventory) text = capturePlugins(text, policy, state, inventory, defs, changes, effects);
  return { text, changes, effects };
}

// Only a value agentcfg wrote (a recorded prior) counts as changed; anything else may be a rule not rendered yet.
function capturePlugins(
  text: string, policy: Policy, state: State, inventory: DeviceInventory, defs: Record<string, AgentDef>, changes: Change[], effects: Effect[],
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
      text = choose(text, policy, item, agent, !on);
      changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-${on ? "off" : "on"} of ${item} as a ${on ? "deny" : "give"} rule` });
      effects.push({ item, agent, scope: "user", layer: "policy", before: on ? "given" : "denied", after: on ? "denied" : "given", state: "applied" });
    }
  }
  return text;
}

// An opposite rule for this agent alone is revoked; a new rule is added only when that does not settle the cell.
function choose(text: string, policy: Policy, item: string, agent: string, on: boolean): string {
  const verb = on ? "give" : "deny";
  const opposite = policy.rules.find((r) => {
    const t = typeof r.to === "string" ? policy.targets[r.to] : r.to;
    return r.verb === (on ? "deny" : "give") && r.items.length === 1 && r.items[0] === item &&
      t?.agents?.length === 1 && t.agents[0] === agent && (t.repos === undefined || t.repos === "*");
  });
  if (opposite) {
    text = removeRule(text, opposite.id ?? ruleId(opposite));
    const e = explain({ ...policy, rules: policy.rules.filter((r) => r !== opposite) }, item, agent, null);
    if (!e.observed && e.visible === on) return text;
  }
  return addRule(text, { verb, items: [item], to: { agents: [agent] } }).text;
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

export function sourcePluginNames(policy: Policy, state: State): string[] {
  const names = new Set<string>();
  for (const def of Object.values(policy.sources)) if (def.native.claude) names.add(pluginOf(def.native.claude));
  for (const k of Object.keys(state.keys)) {
    const m = OWNED.exec(k);
    const own = m?.[2] === "claude" ? ownedKey(state, k) : null;
    if (own) names.add(pluginOf(own.key));
  }
  return [...names].sort();
}
