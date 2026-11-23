import { readFileSync } from "node:fs";
import { builtinAgents, type AgentDef, type Env, type PluginToggleLever } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { installsOf, type DeviceInventory } from "../inventory.js";
import { agentLabel, type Change, type Effect } from "../output.js";
import { editReach } from "../policy/edit.js";
import { effective, entryName, entryRef, explain, sourceMode } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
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

// An in-agent switch-off of an install agentcfg owns takes that agent out of the source's entry, and an in-agent
// switch of a user-scope plugin an entry manages adds or removes that agent in the entry.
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

    if (!nativeReadable(lever)) continue;
    const seen = observeNative(lever, own.key);
    if (!own.enabled || (seen.present && seen.enabled)) continue;
    ({ text, policy } = editReach(text, policy, `source:${alias}`, "deny", { agents: [agent], repos: null }));
    if (seen.present) state.keys[k] = JSON.stringify({ ...JSON.parse(state.keys[k]!), enabled: false });
    else delete state.keys[k];
    const item = `source:${alias}`;
    changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-off of ${item} in ${entryName(entryRef(item)!)}` });
    effects.push({ item, agent, scope: "user", layer: "policy", before: "given", after: "off", state: "applied" });
  }
  if (inventory) text = capturePlugins(text, policy, state, inventory, defs, changes, effects);
  return { text, changes, effects };
}

// Only a value agentcfg wrote (a recorded prior) counts as changed; anything else may be an entry not rendered yet.
function capturePlugins(
  text: string, policy: Policy, state: State, inventory: DeviceInventory, defs: Record<string, AgentDef>,
  changes: Change[], effects: Effect[],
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
      ({ text, policy } = editReach(text, policy, item, on ? "deny" : "give", { agents: [agent], repos: null }));
      changes.push({ operation: "capture", item, summary: `Captured ${agentLabel(agent)}’s switch-${on ? "off" : "on"} of ${item} in ${entryName(entryRef(item)!)}` });
      effects.push({ item, agent, scope: "user", layer: "policy", before: on ? "given" : "off", after: on ? "off" : "given", state: "applied" });
    }
  }
  return text;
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
