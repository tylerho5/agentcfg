import { builtinAgents, type Env } from "../agents/registry.js";
import { agentLabel, type Change, type Effect } from "../output.js";
import { addRule } from "../policy/edit.js";
import { explain, sourceMode } from "../policy/resolve.js";
import type { Policy } from "../policy/types.js";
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
