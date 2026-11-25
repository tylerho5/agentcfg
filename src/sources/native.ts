import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, type Env, type NativeLever } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { commandMissing, type Runner } from "../exec.js";
import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { agentLabel, type Change, type Effect, type NeedsYou } from "../output.js";
import { reaches, reachesAgent } from "../policy/reach.js";
import { explain, sourceMode } from "../policy/resolve.js";
import { NATIVE_AGENTS, type Policy } from "../policy/types.js";
import type { State } from "../state.js";
import { pinTree, sourceRoot } from "./cache.js";

export const marketName = (alias: string) => `${NAME}-${alias}`;

export interface NativeAction {
  alias: string;
  agent: string;
  op: "install" | "reinstall" | "enable" | "disable" | "remove" | "adopt" | "restore";
  key: string;
  pin: string | null;
}

interface Owned {
  key: string;
  pin: string;
  enabled: boolean;
  entry?: unknown;
}

interface Adopted {
  key: string;
  enabled: boolean;
  index?: number;
  entry?: unknown;
}

type CliKind = Exclude<NativeLever["kind"], "pi-package">;

interface CliSpec {
  cli: string;
  // first manifest found in the pinned tree names the plugin
  manifests: string[];
  marketplace: string[];
  entry: (name: string, path: string) => object;
  install: string[];
  uninstall: string[];
  enable: string[];
  disable: string[];
}

const CLI: Record<CliKind, CliSpec> = {
  "claude-plugin": {
    cli: "claude",
    manifests: [".claude-plugin/plugin.json"],
    marketplace: [".claude-plugin", "marketplace.json"],
    entry: (name, path) => ({ name, source: path }),
    install: ["plugin", "install"],
    uninstall: ["plugin", "uninstall"],
    enable: ["plugin", "enable"],
    disable: ["plugin", "disable"],
  },
  // Codex reads a Claude plugin manifest when the tree has no Codex one; off uninstalls and keeps the marketplace.
  "codex-plugin": {
    cli: "codex",
    manifests: [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"],
    marketplace: [".agents", "plugins", "marketplace.json"],
    entry: (name, path) => ({ name, source: { source: "local", path } }),
    install: ["plugin", "add"],
    uninstall: ["plugin", "remove"],
    enable: ["plugin", "add"],
    disable: ["plugin", "remove"],
  },
};

const ownedKey = (alias: string, agent: string) => `native:${alias}:${agent}`;
const adoptedKey = (alias: string, agent: string) => `native-adopted:${alias}:${agent}`;

function readKey<T>(state: State, key: string): T | null {
  const raw = state.keys[key];
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const writeKey = (state: State, key: string, value: unknown) => {
  state.keys[key] = JSON.stringify(value);
};

const readText = (file: string): string | null => {
  try {
    return readFileSync(expandHome(file), "utf8");
  } catch {
    return null;
  }
};

const readJsonObject = (file: string): Record<string, unknown> => {
  const text = readText(file);
  if (text === null || text.trim() === "") return {};
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const piSource = (entry: unknown) => (typeof entry === "string" ? entry : asRecord(entry).source);

const piPackages = (file: string): unknown[] => {
  const packages = readJsonObject(file).packages;
  return Array.isArray(packages) ? packages : [];
};

// A file that exists but cannot be read or parsed (often caught mid-write) says nothing about what is installed.
const parses = (file: string, parse: (text: string) => unknown): boolean => {
  let text: string;
  try {
    text = readFileSync(expandHome(file), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    return text.trim() !== "" && (parse(text), true);
  } catch {
    return false;
  }
};

export function nativeReadable(lever: NativeLever): boolean {
  if (lever.kind === "claude-plugin") return parses(lever.installed, JSON.parse) && parses(lever.settings, JSON.parse);
  if (lever.kind === "codex-plugin") return parses(lever.config, parseToml);
  return parses(lever.settings, JSON.parse);
}

export function observeNative(lever: NativeLever, key: string): { present: boolean; enabled: boolean } {
  if (lever.kind === "claude-plugin") {
    const installs = asRecord(readJsonObject(lever.installed).plugins)[key];
    const present = Array.isArray(installs) && installs.some((e) => asRecord(e).scope === undefined || asRecord(e).scope === "user");
    return { present, enabled: present && asRecord(readJsonObject(lever.settings).enabledPlugins)[key] !== false };
  }
  if (lever.kind === "codex-plugin") {
    let entry: unknown;
    try {
      entry = asRecord(asRecord(parseToml(readText(lever.config) ?? "")).plugins)[key];
    } catch {
      entry = undefined;
    }
    const present = entry !== undefined;
    return { present, enabled: present && asRecord(entry).enabled !== false };
  }
  const present = piPackages(lever.settings).some((e) => piSource(e) === key);
  return { present, enabled: present };
}

// A record that cannot be read says nothing, so the CLI still gets to decide.
function marketplacePresent(lever: Exclude<NativeLever, { kind: "pi-package" }>, name: string): boolean {
  if (lever.kind === "claude-plugin") {
    return !parses(lever.marketplaces, JSON.parse) || Object.hasOwn(readJsonObject(lever.marketplaces), name);
  }
  if (!parses(lever.config, parseToml)) return true;
  return Object.hasOwn(asRecord(asRecord(parseToml(readText(lever.config) ?? "")).marketplaces), name);
}

const status = (o: { present: boolean; enabled: boolean }) => (!o.present ? "absent" : o.enabled ? "enabled" : "disabled");

export function pluginName(lever: NativeLever, tree: string, alias: string): string | null {
  if (lever.kind === "pi-package") return alias;
  for (const m of CLI[lever.kind].manifests) {
    const file = join(tree, ...m.split("/"));
    if (!existsSync(file)) continue;
    const name = readJsonObject(file).name;
    return typeof name === "string" && name ? name : alias;
  }
  return null;
}

const levers = (env: Env) => {
  const defs = builtinAgents(env);
  return Object.fromEntries(NATIVE_AGENTS.flatMap((a) => (defs[a]?.nativeInstall ? [[a, defs[a]!.nativeInstall!]] : []))) as Record<
    string,
    NativeLever
  >;
};

// A reach that holds the agent only in repos leaves the user-scope install as it is: the plugin toggle turns it on or off per checkout.
function userUndecided(policy: Policy, alias: string, agent: string, env: Env): boolean {
  const reach = policy.reach[`source:${alias}`];
  if (!builtinAgents(env)[agent]?.pluginToggle || !reach) return false;
  return !reaches(policy.groups, reach, agent, null) && reachesAgent(reach, agent);
}

const aliasesInState = (state: State) =>
  Object.keys(state.keys).flatMap((k) => /^native(?:-adopted)?:([^:]+):/.exec(k)?.[1] ?? []);

export function planNative(policy: Policy, state: State, env: Env = process.env): { actions: NativeAction[]; needsYou: NeedsYou[] } {
  const actions: NativeAction[] = [];
  const needsYou: NeedsYou[] = [];
  const byAgent = levers(env);
  const aliases = [...new Set([...Object.keys(policy.sources), ...aliasesInState(state)])].sort();
  for (const alias of aliases) {
    const def = policy.sources[alias];
    for (const [agent, lever] of Object.entries(byAgent)) {
      const owned = readKey<Owned>(state, ownedKey(alias, agent));
      const adopted = readKey<Adopted>(state, adoptedKey(alias, agent));
      const label = agentLabel(agent);
      const act = (op: NativeAction["op"], key: string, pin: string | null) => actions.push({ alias, agent, op, key, pin });

      if (!def || sourceMode(policy, alias, agent) !== "native") {
        if (owned) act("remove", owned.key, owned.pin);
        if (adopted) act("restore", adopted.key, null);
        continue;
      }
      const tree = pinTree(alias, def.pin);
      // a tree not on this device yet is reported by the flat renderer; an existing install keeps serving
      if (!existsSync(tree)) continue;
      const name = pluginName(lever, tree, alias);
      if (name === null) {
        needsYou.push({
          reason_code: "native_unsupported",
          agent,
          action: `source:${alias} at ${def.pin.slice(0, 7)} has no ${CLI[lever.kind as CliKind].manifests[0]}, so ${label} cannot install it natively; switch ${agent} to flat mode.`,
        });
        continue;
      }
      const key = lever.kind === "pi-package" ? tree : `${name}@${marketName(alias)}`;
      const on = explain(policy, `source:${alias}`, agent, null).visible;
      const undecided = !on && userUndecided(policy, alias, agent, env);

      if (!owned) {
        if (undecided) continue;
        const upstream = def.native[agent];
        if (upstream && observeNative(lever, upstream).present) {
          if (!def.adopt) {
            needsYou.push({
              reason_code: "native_unowned",
              agent,
              action: `${label} already has ${upstream}, which ${NAME} did not install. Add adopt = true to [sources.${alias}] (${NAME} source add ... --adopt) or remove it in ${label}.`,
            });
            continue;
          }
          act("adopt", upstream, null);
        }
        if (on) act("install", key, def.pin);
        continue;
      }

      const seen = observeNative(lever, owned.key);
      const moved = owned.pin !== def.pin || owned.key !== key;
      if (on) {
        if (seen.present && moved) act("reinstall", key, def.pin);
        else if (!seen.present) act("install", key, def.pin);
        else if (!seen.enabled) act("enable", key, def.pin);
      } else if (undecided) {
        if (seen.present && moved) act("reinstall", key, def.pin);
      } else if (seen.present && seen.enabled) {
        act("disable", owned.key, owned.pin);
      }
    }
  }
  return { actions, needsYou };
}

class StepFailed extends Error {
  constructor(readonly need: NeedsYou) {
    super(need.action);
  }
}

function writeIfChanged(file: string, text: string) {
  if (readText(file) === text) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function writeMarketplace(spec: CliSpec, alias: string, pin: string, name: string) {
  const doc = { name: marketName(alias), owner: { name: NAME }, plugins: [spec.entry(name, `./pins/${pin}`)] };
  writeIfChanged(join(sourceRoot(alias), ...spec.marketplace), JSON.stringify(doc, null, 2) + "\n");
}

function editPackages(lever: Extract<NativeLever, { kind: "pi-package" }>, edit: (packages: unknown[]) => unknown[]) {
  const file = expandHome(lever.settings);
  const text = readText(file);
  const base = text !== null && text.trim() !== "" ? text : "{}\n";
  const doc = JSON.parse(base) as unknown;
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error(`${file} is not a JSON object`);
  const before = (doc as { packages?: unknown }).packages;
  const next = edit(Array.isArray(before) ? [...before] : []);
  writeIfChanged(file, setPath(base, ["packages"], next));
}

export async function applyNative(
  actions: NativeAction[], state: State, run: Runner, env: Env = process.env,
): Promise<{ changed: Change[]; effects: Effect[]; needsYou: NeedsYou[] }> {
  const out = { changed: [] as Change[], effects: [] as Effect[], needsYou: [] as NeedsYou[] };
  const byAgent = levers(env);
  const failed = new Set<string>();
  for (const a of actions) {
    const pair = `${a.alias}:${a.agent}`;
    const lever = byAgent[a.agent];
    if (!lever || failed.has(pair)) continue;
    const label = agentLabel(a.agent);
    const owned = readKey<Owned>(state, ownedKey(a.alias, a.agent));
    const adopted = readKey<Adopted>(state, adoptedKey(a.alias, a.agent));
    const before = status(observeNative(lever, a.op === "reinstall" || a.op === "remove" ? owned?.key ?? a.key : a.key));
    try {
      const summary = lever.kind === "pi-package"
        ? applyPi(a, lever, state, owned, adopted)
        : await applyCli(a, lever, CLI[lever.kind], state, owned, adopted, run);
      out.changed.push({ operation: a.op, item: `source:${a.alias}`, summary: `${summary} in ${label}` });
      if (a.op !== "adopt" && a.op !== "restore") {
        const after = a.op === "disable" ? (lever.kind === "claude-plugin" ? "disabled" : "absent") : a.op === "remove" ? "absent" : "enabled";
        out.effects.push({ item: `source:${a.alias}`, agent: a.agent, scope: "user", layer: "config", before, after, state: "applied" });
      }
    } catch (e) {
      failed.add(pair);
      out.needsYou.push(
        e instanceof StepFailed
          ? e.need
          : {
              reason_code: "native_failed",
              agent: a.agent,
              action: `${NAME} could not ${a.op} source:${a.alias} in ${label} (${(e as Error).message}); nothing was recorded. Fix it, then sync again.`,
            },
      );
    }
  }
  return out;
}

async function applyCli(
  a: NativeAction, lever: Exclude<NativeLever, { kind: "pi-package" }>, spec: CliSpec, state: State,
  owned: Owned | null, adopted: Adopted | null, run: Runner,
): Promise<string> {
  const label = agentLabel(a.agent);
  const step = async (args: string[]) => {
    const line = [spec.cli, ...args].join(" ");
    let code: number;
    try {
      code = (await run(spec.cli, args)).status;
    } catch (e) {
      if (!commandMissing(e)) throw e;
      throw new StepFailed({
        reason_code: "native_cli_missing",
        agent: a.agent,
        action: `${label}'s CLI (${spec.cli}) was not found, so source:${a.alias} was not changed there. Install it or switch ${a.agent} to flat mode, then sync again.`,
      });
    }
    if (code !== 0) {
      throw new StepFailed({
        reason_code: "native_failed",
        agent: a.agent,
        action: `${label} failed to run \`${line}\` (exit ${code}) for source:${a.alias}; ${NAME} recorded nothing. Fix it, then sync again.`,
      });
    }
  };
  const manifest = () => writeMarketplace(spec, a.alias, a.pin!, a.key.slice(0, a.key.lastIndexOf("@")));
  const own = (enabled: boolean, pin = a.pin!) => writeKey(state, ownedKey(a.alias, a.agent), { key: a.key, pin, enabled });
  const pin7 = (a.pin ?? "").slice(0, 7);
  switch (a.op) {
    case "install":
      manifest();
      await step(["plugin", "marketplace", "add", sourceRoot(a.alias)]);
      await step([...spec.install, a.key]);
      own(true);
      return `Installed ${a.key} from source:${a.alias} at ${pin7}`;
    case "reinstall":
      await step([...spec.uninstall, owned!.key]);
      manifest();
      await step([...spec.install, a.key]);
      own(true);
      return `Reinstalled ${a.key} at source:${a.alias}'s new pin ${pin7}`;
    case "enable":
      manifest();
      await step([...spec.enable, a.key]);
      own(true);
      return `Turned on ${a.key}`;
    case "disable":
      await step([...spec.disable, a.key]);
      own(false);
      return `Turned off ${a.key}`;
    case "adopt": {
      const was = observeNative(lever, a.key);
      await step([...spec.uninstall, a.key]);
      writeKey(state, adoptedKey(a.alias, a.agent), { key: a.key, enabled: was.enabled });
      return `Took over ${a.key} for source:${a.alias} and saved it to put back later`;
    }
    case "remove":
      if (observeNative(lever, a.key).present) await step([...spec.uninstall, a.key]);
      if (marketplacePresent(lever, marketName(a.alias))) await step(["plugin", "marketplace", "remove", marketName(a.alias)]);
      delete state.keys[ownedKey(a.alias, a.agent)];
      return `Removed ${a.key} and the ${marketName(a.alias)} marketplace`;
    case "restore":
      if (!observeNative(lever, a.key).present) await step([...spec.install, a.key]);
      if (adopted && !adopted.enabled && lever.kind === "claude-plugin") await step([...spec.disable, a.key]);
      delete state.keys[adoptedKey(a.alias, a.agent)];
      return `Put back ${a.key}`;
  }
}

function applyPi(
  a: NativeAction, lever: Extract<NativeLever, { kind: "pi-package" }>, state: State, owned: Owned | null, adopted: Adopted | null,
): string {
  const at = (packages: unknown[], key: string) => packages.findIndex((e) => piSource(e) === key);
  const insert = (packages: unknown[], entry: unknown, index: number | undefined) => {
    packages.splice(index === undefined ? packages.length : Math.min(index, packages.length), 0, entry);
    return packages;
  };
  const own = (enabled: boolean) => writeKey(state, ownedKey(a.alias, a.agent), { key: a.key, pin: a.pin, enabled });
  const withSource = (entry: unknown, source: string) => (entry !== null && typeof entry === "object" ? { ...entry, source } : source);
  switch (a.op) {
    case "install":
    case "enable":
      editPackages(lever, (p) => (at(p, a.key) >= 0 ? p : insert(p, withSource(adopted?.entry, a.key), adopted?.index)));
      own(true);
      return a.op === "install" ? `Added ${a.key} to the packages` : `Turned on ${a.key}`;
    case "reinstall":
      editPackages(lever, (p) => {
        const i = at(p, owned!.key);
        if (i < 0) return insert(p, withSource(adopted?.entry, a.key), undefined);
        p[i] = withSource(p[i], a.key);
        return p;
      });
      own(true);
      return `Moved source:${a.alias}'s package to its new pin ${(a.pin ?? "").slice(0, 7)}`;
    case "disable":
      editPackages(lever, (p) => p.filter((e) => piSource(e) !== a.key));
      own(false);
      return `Removed ${a.key} from the packages`;
    case "adopt": {
      let saved: Adopted = { key: a.key, enabled: true };
      editPackages(lever, (p) => {
        const i = at(p, a.key);
        if (i < 0) return p;
        saved = { key: a.key, enabled: true, index: i, entry: p[i] };
        p.splice(i, 1);
        return p;
      });
      writeKey(state, adoptedKey(a.alias, a.agent), saved);
      return `Took over ${a.key} for source:${a.alias} and saved it to put back later`;
    }
    case "remove":
      editPackages(lever, (p) => p.filter((e) => piSource(e) !== a.key));
      delete state.keys[ownedKey(a.alias, a.agent)];
      return `Removed ${a.key} from the packages`;
    case "restore":
      editPackages(lever, (p) => (at(p, a.key) >= 0 ? p : insert(p, adopted?.entry ?? a.key, adopted?.index)));
      delete state.keys[adoptedKey(a.alias, a.agent)];
      return `Put back ${a.key}`;
  }
}
