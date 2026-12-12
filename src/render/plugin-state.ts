import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { codexTrusted } from "../agents/codex.js";
import { activeAgents, loadRegistry, projectTrusted, type AgentDef, type Env, type PluginToggleLever } from "../agents/registry.js";
import { expandHome, type Checkout, type Device } from "../device.js";
import { deviceInventory, installsOf, nativeSourceOf, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { explain, effective, sourceMode } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";
import { overlayGate } from "../overlay.js";
import { loadState, type State } from "../state.js";
import { trackedPaths } from "../worktrees.js";
import { PLUGIN_KEY, pluginValue, readOwned, readWrote } from "./overrides.js";

export type CellState = "on" | "off" | null;

// A source cell no entry decides is left as the agent has it, like an unmanaged plugin.
export function cellAt(policy: Policy, item: string, agent: string, repo: string | null): CellState {
  const e = explain(policy, item, agent, repo);
  if (e.visible) return "on";
  if (parseItemId(item)?.kind === "plugin") return e.observed ? null : "off";
  return e.entry ? "off" : null;
}

// Per agent, the plugin ids that are on, each with whether the entry that turns it on sits in a git-tracked file.
export type PluginState = Record<string, Map<string, { tracked: boolean }>>;

export interface PluginStateArgs {
  registry: Record<string, AgentDef>;
  agents: string[];
  inventory: DeviceInventory;
  checkout: Checkout | null;
  env?: Env;
  // The state once a sync applies this policy, instead of the files as they are.
  plan?: { policy: Policy; state: State };
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

// The values the policy writes for each install at one scope, as planPlugins and planNative apply them.
function decided(policy: Policy, entries: PluginEntry[], lever: PluginToggleLever, agent: string, repo: string | null): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const eff = effective(policy, agent, repo).plugins;
  const natives = Object.keys(policy.sources).filter((s) => sourceMode(policy, s, agent) === "native").map((s) => `source:${s}`);
  for (const item of [...[...eff.on, ...eff.off].map((n) => `plugin:${n}`), ...natives]) {
    const here = cellAt(policy, item, agent, repo);
    if (here === null) continue;
    if (repo !== null && (here === cellAt(policy, item, agent, null) || (here === "on" && lever.kind === "pi-packages"))) continue;
    const parsed = parseItemId(item)!;
    const hits = parsed.kind === "source" ? entries.filter((p) => nativeSourceOf(p) === parsed.name) : installsOf(entries, parsed.name);
    if (hits === "ambiguous") continue;
    for (const p of hits) if (repo !== null || p.scope === "user") out.set(p.id, here === "on");
  }
  return out;
}

export async function pluginsAt(args: PluginStateArgs): Promise<PluginState> {
  const { registry, agents, inventory, checkout: co, plan } = args;
  const env = args.env ?? process.env;
  const out: PluginState = {};
  for (const a of agents) {
    const def = registry[a];
    const lever = def?.pluginToggle;
    if (!def || !lever) continue;
    const entries = inventory.plugins.filter((p) => p.agent === a);
    const user = new Map(entries.filter((p) => p.scope === "user").map((p) => [p.id, p.enabled]));
    if (plan) for (const [id, on] of decided(plan.policy, entries, lever, a, null)) user.set(id, on);
    const on = new Map<string, { tracked: boolean }>();
    out[a] = on;
    if (!co) {
      for (const [id, v] of user) if (v) on.set(id, { tracked: false });
      continue;
    }
    const want = plan ? decided(plan.policy, entries, lever, a, co.identity) : new Map<string, boolean>();
    const userConfig = lever.kind === "codex-plugins" ? readText(expandHome(lever.user)) ?? "" : "";
    const projects = entries.filter((p) => p.scope === "project").map((p) => ({ id: p.id, dirs: new Set(p.projects.map(real)) }));
    for (const wt of co.worktrees) {
      const value = new Map<string, { on: boolean; file: string | null }>();
      for (const [id, v] of user) value.set(id, { on: v, file: null });
      const here = real(wt);
      for (const p of projects) if (p.dirs.has(here)) value.set(p.id, { on: true, file: null });
      const trusted = lever.kind === "codex-plugins" ? codexTrusted(userConfig, wt) : projectTrusted(def, wt, env);
      const own = join(wt, lever.checkout);
      const files = [...(lever.kind === "json-map" && lever.shared ? [join(wt, lever.shared)] : []), own];
      const texts = new Map(trusted ? files.flatMap((f) => {
        const t = readText(f);
        return t === null ? [] : [[f, t] as const];
      }) : []);
      const tracked = texts.size ? await trackedPaths(wt, [...texts.keys()]) ?? new Set<string>() : new Set<string>();
      // A tracked file enplace can edit under skip-worktree is not read-only: the plan's values apply there.
      if (tracked.has(own) && (await overlayGate(wt, own, plan?.state ?? loadState(), trusted)).kind === "overlay") tracked.delete(own);
      for (const file of files) {
        const text = texts.get(file);
        if (!trusted || (text === undefined && !(plan && file === own))) continue;
        const owned = plan && file === own ? readOwned(plan.state, file, PLUGIN_KEY[lever.kind]) : [];
        const wrote = plan && file === own ? readWrote(plan.state, file) : {};
        for (const p of entries) {
          let v = text === undefined ? null : pluginValue(lever.kind, text, p.id, true) ?? null;
          if (plan && file === own && !tracked.has(file)) {
            const mine = owned.includes(p.id) && wrote[p.id] === v;
            const changed = owned.includes(p.id) && !mine && v !== null;
            if (!changed && want.has(p.id)) v = want.get(p.id)!;
            else if (mine) v = null;
          }
          if (v !== null) value.set(p.id, { on: v, file });
        }
      }
      for (const [id, v] of value) {
        if (!v.on) continue;
        const t = v.file !== null && tracked.has(v.file);
        on.set(id, { tracked: (on.get(id)?.tracked ?? false) || t });
      }
    }
  }
  return out;
}

// This device's inventory and each checkout's planned plugin state, read once and shared by the planners of one sync.
export interface PluginStates {
  inventory: DeviceInventory;
  at(checkout: Checkout | null): Promise<PluginState>;
}

export function pluginStates(policy: Policy, device: Pick<Device, "repo" | "device">, state: State, env: Env = process.env): PluginStates {
  const registry = loadRegistry(policy, env);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const inventory = deviceInventory(device);
  const memo = new Map<string, Promise<PluginState>>();
  return {
    inventory,
    at: (checkout) => {
      const key = JSON.stringify(checkout && [checkout.path, checkout.identity, checkout.worktrees]);
      let out = memo.get(key);
      if (!out) {
        out = pluginsAt({ registry, agents, inventory, checkout, env, plan: { policy, state } });
        memo.set(key, out);
      }
      return out;
    },
  };
}

export interface SkillPlugin {
  // one plugin or native source, however many installs of it are on
  key: string;
  label: string;
}

// Each skill name the agent's plugins that are on deliver, by folder name, with the plugins that deliver it.
export function pluginSkills(inventory: DeviceInventory, agent: string, on: ReadonlyMap<string, unknown> | undefined): Map<string, SkillPlugin[]> {
  const entries = inventory.plugins.filter((p) => p.agent === agent);
  const out = new Map<string, SkillPlugin[]>();
  for (const p of entries) {
    if (!on?.has(p.id)) continue;
    const alias = nativeSourceOf(p);
    const key = alias ? `source:${alias}` : p.id;
    const label = alias ? `source:${alias}` : installsOf(entries, p.name) === "ambiguous" ? `plugin:${p.id}` : `plugin:${p.name}`;
    for (const s of p.skills) {
      const list = out.get(s) ?? [];
      if (!list.some((x) => x.key === key)) list.push({ key, label });
      out.set(s, list);
    }
  }
  return out;
}
