import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codexTrusted } from "../agents/codex.js";
import { projectTrusted, type AgentDef, type Env } from "../agents/registry.js";
import { expandHome, type Checkout } from "../device.js";
import { nativeSourceOf, type DeviceInventory, type PluginEntry } from "../inventory.js";
import { NAME } from "../name.js";
import { agentLabel, type NeedsYou } from "../output.js";
import { effective, explain, sourceMode } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";
import type { State } from "../state.js";
import { gitPath } from "../worktrees.js";
import { trackedPaths } from "./links.js";
import { PLUGIN_KEY, readOwned, type OverridePlan, type PluginWant } from "./overrides.js";

export interface PluginPlanArgs {
  policy: Policy;
  inventory: DeviceInventory;
  registry: Record<string, AgentDef>;
  agents: string[];
  state: State;
  checkout: Checkout | null;
  env?: Env;
}

type CellState = "on" | "off" | null;

// A source cell no rule decides is left as the agent has it, like an unmanaged plugin.
function cellAt(policy: Policy, item: string, agent: string, repo: string | null): CellState {
  const e = explain(policy, item, agent, repo);
  if (e.visible) return "on";
  if (parseItemId(item)?.kind === "plugin") return e.observed ? null : "off";
  return e.decidedBy.length ? "off" : null;
}

// `<name>@<marketplace>` is the qualified form only when this device has that pair, as in checkItem.
function installsOf(entries: PluginEntry[], name: string): PluginEntry[] | "ambiguous" {
  const own = entries.filter((p) => !nativeSourceOf(p));
  const at = name.lastIndexOf("@");
  const qualified = at > 0 && own.some((p) => p.name === name.slice(0, at) && p.marketplace === name.slice(at + 1));
  const hits = qualified ? own.filter((p) => `${p.name}@${p.marketplace}` === name) : own.filter((p) => p.name === name);
  return !qualified && new Set(hits.map((p) => p.marketplace)).size > 1 ? "ambiguous" : hits;
}

const ruleRepos = (policy: Policy): string[] => {
  const targets = [...Object.values(policy.targets), ...policy.rules.flatMap((r) => (typeof r.to === "string" ? [] : [r.to]))];
  return [...new Set(targets.flatMap((t) => (t.repos === undefined ? [] : [t.repos].flat())).filter((r) => !r.includes("*")))];
};

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

export async function planPlugins(args: PluginPlanArgs): Promise<OverridePlan> {
  const { policy, inventory, registry, agents, state, checkout: co } = args;
  const env = args.env ?? process.env;
  const plan: OverridePlan = { actions: [], needsYou: [], unchanged: [] };
  const scopeId = co ? `repo:${co.identity ?? co.path}` : "user";
  const said = new Set<string>();
  const need = (n: NeedsYou) => {
    const k = `${n.reason_code}\0${n.agent}\0${n.action}`;
    if (said.has(k)) return;
    said.add(k);
    plan.needsYou.push(n);
  };
  const absent = (item: string, agent: string) => {
    if (said.has(`absent\0${item}\0${agent}`)) return;
    said.add(`absent\0${item}\0${agent}`);
    plan.unchanged.push({
      items: [item], reason_code: "not_installed_here",
      reason: `${item} is not installed for ${agentLabel(agent)} on this device, so ${NAME} left ${scopeId === "user" ? "user scope" : scopeId} as it is`,
    });
  };
  const written: string[] = [];

  for (const a of agents) {
    const def = registry[a]!;
    const lever = def.pluginToggle;
    if (!lever) {
      if (co) continue;
      const repos = [null, ...ruleRepos(policy)];
      const items = [...new Set(policy.rules.flatMap((r) => r.items).filter((i) => parseItemId(i)?.kind === "plugin"))].sort();
      for (const item of items.filter((i) => repos.some((r) => cellAt(policy, i, a, r) !== null))) {
        need({
          reason_code: "cannot_enforce", agent: a,
          action: `${agentLabel(a)} has no per-agent plugin switch, so ${NAME} cannot enforce ${item} for ${a}. Leave ${a} out of the rule.`,
        });
      }
      continue;
    }
    const entries = inventory.plugins.filter((p) => p.agent === a);
    const items: Record<string, string> = {};
    for (const p of entries) {
      const alias = nativeSourceOf(p);
      items[p.id] = alias ? `source:${alias}` : `plugin:${p.name}`;
    }
    const resolve = (item: string): PluginEntry[] | null => {
      const parsed = parseItemId(item)!;
      if (parsed.kind === "source") return entries.filter((p) => nativeSourceOf(p) === parsed.name);
      const hits = installsOf(entries, parsed.name);
      if (hits !== "ambiguous") return hits;
      need({
        reason_code: "ambiguous_plugin", agent: a, scope: scopeId,
        action: `More than one marketplace gives ${agentLabel(a)} ${item} on this device, so ${NAME} left it as it is. Name the plugin with its marketplace.`,
      });
      return null;
    };

    if (!co) {
      const eff = effective(policy, a, null).plugins;
      const want: PluginWant[] = [];
      for (const name of [...eff.on, ...eff.off]) {
        const item = `plugin:${name}`;
        const hits = resolve(item);
        if (!hits) continue;
        const users = hits.filter((p) => p.scope === "user");
        if (!users.length) absent(item, a);
        for (const p of users) want.push({ id: p.id, item, on: eff.on.includes(name) });
      }
      const here = new Set(entries.map((p) => p.id));
      const priors = Object.keys(state.keys).flatMap((k) => (k.startsWith(`pluginprior:${a}:`) ? [k.slice(`pluginprior:${a}:`.length)] : []));
      const restore = priors.filter((id) => here.has(id) && !want.some((w) => w.id === id)).map((id) => ({ id, item: items[id]!, on: false }));
      const drop = priors.filter((id) => !here.has(id));
      if (want.length || restore.length || drop.length) {
        plan.actions.push({ kind: "plugin", lever: lever.kind, agent: a, scope: "user", file: expandHome(lever.user), checkout: false, want, restore, drop, items });
      }
      continue;
    }

    const want: PluginWant[] = [];
    const natives = Object.keys(policy.sources).filter((s) => sourceMode(policy, s, a) === "native").map((s) => `source:${s}`);
    const repoEff = effective(policy, a, co.identity).plugins;
    for (const item of [...[...repoEff.on, ...repoEff.off].map((n) => `plugin:${n}`), ...natives]) {
      const there = cellAt(policy, item, a, co.identity);
      const user = cellAt(policy, item, a, null);
      if (there === null || there === user) continue;
      const hits = resolve(item);
      if (!hits) continue;
      if (!hits.length) {
        absent(item, a);
        continue;
      }
      if (there === "on" && lever.kind === "pi-packages") {
        if (user === "off" || hits.some((p) => !p.enabled)) {
          need({
            reason_code: "cannot_enforce", agent: a, scope: scopeId,
            action: `Pi can turn ${item} on in one repo only by installing a project copy, and ${NAME} does not install plugins. Turn it on at user scope or change the rules.`,
          });
        }
        continue;
      }
      for (const p of hits) want.push({ id: p.id, item, on: there === "on" });
    }

    const key = PLUGIN_KEY[lever.kind];
    let codexSaid = false;
    for (const wt of co.worktrees) {
      const file = join(wt, lever.checkout);
      if (!want.length && !readOwned(state, file, key).length) continue;
      const tracked = await trackedPaths(wt, [file]);
      if (!tracked) {
        need({ reason_code: "tracked_check_failed", scope: scopeId, action: `git ls-files failed in ${wt}; fix the checkout, then sync again.` });
        continue;
      }
      if (tracked.size) {
        const names = [...new Set(want.map((w) => w.item))];
        need({
          reason_code: "tracked_settings", agent: a, scope: scopeId,
          action: `${file} is tracked by git; ${NAME} does not edit it. ${names.length ? `Set ${names.join(", ")} there through repo review.` : `Clear ${NAME}'s entries there through repo review.`}`,
        });
        continue;
      }
      plan.actions.push({ kind: "plugin", lever: lever.kind, agent: a, scope: scopeId, file, checkout: true, want, restore: [], drop: [], items });
      written.push(file);
      if (!want.length) continue;
      const names = [...new Set(want.map((w) => w.item))].join(", ");
      if (lever.kind === "codex-plugins" && !codexSaid && !codexTrusted(readText(expandHome(lever.user)), co.path)) {
        codexSaid = true;
        need({
          reason_code: "codex_untrusted", agent: a, scope: scopeId,
          action: `Codex ignores ${file} until it trusts ${co.path}, so ${names} stays as it is there. Open Codex there and trust the project.`,
        });
      }
      if (def.requiresProjectTrust && !projectTrusted(def, wt, env)) {
        need({
          reason_code: "pi_untrusted", agent: a, scope: scopeId,
          action: `${a} will not load ${file} until you trust ${wt}, so ${names} stays as it is there. Open ${a} there and answer Trust, or start it with --approve.`,
        });
      }
    }
  }

  if (co && written.length) plan.actions.push({ kind: "exclude", file: await gitPath(co.path, "info/exclude"), worktrees: co.worktrees, paths: written });
  return plan;
}
