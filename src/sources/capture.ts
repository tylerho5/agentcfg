import { builtinAgents, type Env } from "../agents/registry.js";
import { agentLabel, type Change, type Effect } from "../output.js";
import { addRule } from "../policy/edit.js";
import { explain, sourceMode } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
import type { State } from "../state.js";
import { pinTree } from "./cache.js";
import { observeNative, pluginName } from "./native.js";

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

// An in-agent switch-off of an install agentcfg owns becomes a deny rule for that agent.
export function captureNative(text: string, policy: Policy, state: State, env: Env = process.env): { text: string; changes: Change[]; effects: Effect[] } {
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
  return { text, changes, effects };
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
