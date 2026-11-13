import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, envDir, type Env } from "./agents/registry.js";
import { discoverCheckouts, type Checkout, type Device } from "./device.js";
import { runCommand, type Runner } from "./exec.js";
import { runGit } from "./git.js";
import { NAME } from "./name.js";
import { agentLabel } from "./output.js";
import type { External, Rule, Target, Verb } from "./policy/types.js";

export type ExternalEntries = Record<string, External>;

export interface ExternalOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  pluginsFile?: string;
  managedSettingsFile?: string;
  run?: Runner;
  checkouts?: Checkout[];
  previous?: Record<string, Readonly<External>>;
  // per agent, plugin names agentcfg installs there itself
  managedPlugins?: Readonly<Record<string, readonly string[]>>;
  // plugin name -> aliases of the sources that plugin is a copy of
  sourceAliases?: Readonly<Record<string, readonly string[]>>;
}

// Entry ids: plugin:<name>, connector:<name>, repo-skills:<identity>, repo-mcp:<identity>.
interface ControlSpec {
  text: string;
  allows: readonly Verb[];
  sourceKind: string;
  ownerAction: string;
  state: string;
  next: string;
}

export const CONTROLS = {
  plugin: {
    text: "none", allows: ["use_plugin"], sourceKind: "org plugin", ownerAction: "Ask the org administrator to change the plugin policy",
    state: "org-enabled", next: `Change the org policy, then run ${NAME} sync`,
  },
  userPlugin: {
    text: "none", allows: ["use_plugin"], sourceKind: "plugin installed outside agentcfg", ownerAction: "Turn the plugin off where it is installed",
    state: "installed", next: `Turn it off, then run ${NAME} sync and retry`,
  },
  connector: {
    text: 'off for all (connectors = "off")', allows: [], sourceKind: "connector",
    ownerAction: 'Set connectors = "off" under [agents.claude], or remove the connector in claude.ai',
    state: "connected", next: `Change the connector in claude.ai, then run ${NAME} sync`,
  },
  repoSkills: {
    text: "personal copy wins a name clash; otherwise none", allows: [], sourceKind: "team-committed skill",
    ownerAction: "Ask the repo owners to change the committed skill, or add a personal skill of the same name",
    state: "team-committed", next: `Change the committed copy in that repo, then run ${NAME} sync`,
  },
  repoMcp: {
    text: "none", allows: [], sourceKind: "team-committed MCP server", ownerAction: "Ask the repo owners to change the committed .mcp.json",
    state: "team-committed", next: `Change the committed .mcp.json in that repo, then run ${NAME} sync`,
  },
} as const satisfies Record<string, ControlSpec>;

const BY_PREFIX: Record<string, ControlSpec> = {
  "plugin:": CONTROLS.plugin,
  "connector:": CONTROLS.connector,
  "repo-skills:": CONTROLS.repoSkills,
  "repo-mcp:": CONTROLS.repoMcp,
};
const USER_PLUGIN = "user, installed plugin";
const specFor = (key: string, e: Readonly<External>): ControlSpec | undefined =>
  key.startsWith("plugin:") && e.owner === USER_PLUGIN ? CONTROLS.userPlugin : Object.entries(BY_PREFIX).find(([p]) => key.startsWith(p))?.[1];

// How a user turns a plugin off in each agent that has a plugin system.
const PLUGIN_OFF: Record<string, string> = {
  claude: "claude plugin disable",
  codex: "codex plugin remove, or enabled = false under its [plugins] table in config.toml",
};

function ownerAction(key: string, e: Readonly<External>, spec: ControlSpec): string {
  if (spec !== CONTROLS.userPlugin) return spec.ownerAction;
  const how = e.agents.filter((a) => PLUGIN_OFF[a]).map((a) => `${agentLabel(a)}: ${PLUGIN_OFF[a]}`);
  return `Turn off ${key.slice("plugin:".length)} where it is installed${how.length ? ` (${how.join("; ")})` : ""}`;
}

// A plugin providing source:<alias> copies that source: giving the source is fine, but deny and only miss the copy.
const RESTRICTS: readonly Verb[] = ["deny", "only"];

function serves(key: string, e: Readonly<External>, item: string, verb: Verb): boolean {
  if (e.provides.includes(item)) return !item.startsWith("source:") || RESTRICTS.includes(verb);
  if (!RESTRICTS.includes(verb) || !key.startsWith("plugin:") || !item.startsWith("skill:")) return false;
  if (!e.provides.some((p) => p.startsWith("source:"))) return false;
  return e.provides.includes(`skill:${key.slice("plugin:".length)}:${item.slice("skill:".length)}`);
}

export interface Refusal {
  reason_code: "external_read_only";
  entry: string;
  owner: string;
  item: string;
  verb: Verb;
  source_kind: string;
  owner_action: string;
  state: string;
  next: string;
}

// An entry no target agent sees cannot conflict, except with only, which acts outside its target.
export function checkControl(
  rule: Rule, entries: Record<string, Readonly<External>>, owned: ReadonlySet<string> = new Set(), target?: Target,
): Refusal | null {
  const agents = rule.verb !== "only" && target?.agents?.length ? target.agents : null;
  for (const item of rule.items) {
    if (owned.has(item)) continue;
    for (const key of Object.keys(entries).sort()) {
      const e = entries[key]!;
      const spec = specFor(key, e);
      if (!spec || !serves(key, e, item, rule.verb)) continue;
      if (agents && !e.agents.some((a) => agents.includes(a))) continue;
      if (spec.allows.includes(rule.verb) && (rule.verb !== "use_plugin" || key.startsWith("plugin:"))) continue;
      return {
        reason_code: "external_read_only", entry: key, owner: e.owner ?? "", item, verb: rule.verb,
        source_kind: spec.sourceKind, owner_action: ownerAction(key, e, spec), state: spec.state, next: spec.next,
      };
    }
  }
  return null;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const dirs = (d: string) => {
  try {
    return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};
const hasFile = (f: string) => { try { readFileSync(f); return true; } catch { return false; } };
const uniq = (xs: string[]) => [...new Set(xs)].sort();
const pluginName = (key: string) => key.split("@")[0]!;

export function managedSettingsPath(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (platform === "win32") return "C:\\ProgramData\\ClaudeCode\\managed-settings.json";
  return "/etc/claude-code/managed-settings.json";
}

export function mcpServerNames(doc: unknown, bareMap = false): string[] {
  const d = obj(doc);
  if (d.mcpServers !== undefined) return Object.keys(obj(d.mcpServers));
  const vals = Object.values(d);
  return bareMap && vals.length > 0 && vals.every((v) => v && typeof v === "object" && !Array.isArray(v)) ? Object.keys(d) : [];
}

export const SCOPE_RANK: Record<string, number> = { everywhere: 3, user: 2, project: 1 };

type Found = Map<string, Pick<External, "owner" | "scope" | "provides">>;

const treeProvides = (name: string, dir: string) => [
  ...dirs(join(dir, "skills")).filter((s) => hasFile(join(dir, "skills", s, "SKILL.md"))).map((s) => `skill:${name}:${s}`),
  ...mcpServerNames(readJson(join(dir, ".mcp.json")), true).map((m) => `mcp:${m}`),
];

function claudePlugins(pluginsFile: string, managedSettingsFile: string, skip: ReadonlySet<string>): Found {
  const managed = new Set(
    Object.entries(obj(obj(readJson(managedSettingsFile)).enabledPlugins)).filter(([, v]) => v === true).map(([k]) => pluginName(k)),
  );
  const installed = obj(obj(readJson(pluginsFile)).plugins);
  const found = new Map<string, { provides: string[]; scopes: Set<string> }>();
  for (const [key, installs] of Object.entries(installed)) {
    const name = pluginName(key);
    if (skip.has(name)) continue;
    const cur = found.get(name) ?? { provides: [], scopes: new Set<string>() };
    for (const inst of Array.isArray(installs) ? installs : []) {
      const i = obj(inst);
      if (typeof i.scope === "string") cur.scopes.add(i.scope);
      if (typeof i.installPath === "string") cur.provides.push(...treeProvides(name, i.installPath));
    }
    found.set(name, cur);
  }
  for (const name of managed) if (!found.has(name) && !skip.has(name)) found.set(name, { provides: [], scopes: new Set() });
  return new Map([...found].map(([name, f]) => {
    const isManaged = managed.has(name);
    return [name, {
      owner: isManaged ? "organization, managed settings" : USER_PLUGIN,
      scope: isManaged ? "everywhere" : f.scopes.has("user") ? "user" : "project",
      provides: f.provides,
    }];
  }));
}

// Codex keeps [plugins."<name>@<marketplace>"] in config.toml and each install under plugins/cache/<marketplace>/<name>/<version>.
function codexPlugins(home: string, skip: ReadonlySet<string>): Found {
  let doc: Record<string, unknown>;
  try {
    doc = obj(parseToml(readFileSync(join(home, "config.toml"), "utf8")));
  } catch {
    return new Map();
  }
  const found: Found = new Map();
  for (const [key, entry] of Object.entries(obj(doc.plugins))) {
    const [name, market] = [pluginName(key), key.slice(key.indexOf("@") + 1)];
    if (obj(entry).enabled === false || skip.has(name)) continue;
    const base = join(home, "plugins", "cache", market, name);
    const provides = key.includes("@") ? dirs(base).flatMap((v) => treeProvides(name, join(base, v))) : [];
    found.set(name, { owner: USER_PLUGIN, scope: "user", provides: [...(found.get(name)?.provides ?? []), ...provides] });
  }
  return found;
}

function addPlugins(out: ExternalEntries, agent: string, found: Found, aliases: Readonly<Record<string, readonly string[]>>) {
  for (const [name, f] of found) {
    const key = `plugin:${name}`;
    const prev = out[key];
    const wider = prev && (SCOPE_RANK[prev.scope ?? ""] ?? 0) >= (SCOPE_RANK[f.scope ?? ""] ?? 0) ? prev : f;
    out[key] = {
      owner: wider.owner, agents: uniq([...(prev?.agents ?? []), agent]), scope: wider.scope,
      provides: uniq([...(prev?.provides ?? []), ...f.provides, ...(aliases[name] ?? []).map((a) => `source:${a}`)]),
      control: CONTROLS.plugin.text,
    };
  }
}

export function parseConnectors(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^claude\.ai (.+?):\s/.exec(line.trim());
    if (m) names.push(m[1]!);
  }
  return uniq(names);
}

async function connectors(run: Runner, previous: Record<string, Readonly<External>>, out: ExternalEntries) {
  let stdout: string | null = null;
  try {
    const res = await run("claude", ["mcp", "list"], { timeoutMs: 30_000 });
    if (res.status === 0) stdout = res.stdout;
  } catch {
    stdout = null;
  }
  if (stdout === null) {
    for (const [k, v] of Object.entries(previous)) if (k.startsWith("connector:")) out[k] = { ...v };
    return;
  }
  for (const name of parseConnectors(stdout)) {
    out[`connector:${name}`] = {
      owner: "claude.ai account", agents: ["claude"], scope: "everywhere",
      provides: [`mcp:claude.ai ${name}`], control: CONTROLS.connector.text,
    };
  }
}

async function tracked(dir: string, paths: string[]): Promise<string[]> {
  const r = await runGit(dir, ["ls-files", "-z", "--", ...paths]);
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

async function repos(env: Env, checkouts: Checkout[], out: ExternalEntries) {
  const agents = Object.values(builtinAgents(env)).filter((a) => a.id !== "generic");
  const roots = [...new Set(agents.flatMap((a) => a.skillRoots.project.map((r) => r.path)))];
  const mcpFiles = [...new Set(agents.flatMap((a) => (a.mcp.project ? [a.mcp.project] : [])))];
  const skills = new Map<string, { provides: Set<string>; agents: Set<string> }>();
  const servers = new Map<string, { provides: Set<string>; agents: Set<string> }>();
  const slot = (m: typeof skills, id: string) => m.get(id) ?? m.set(id, { provides: new Set(), agents: new Set() }).get(id)!;

  for (const c of checkouts) {
    if (!c.identity) continue;
    for (const root of roots) {
      const files = await tracked(c.path, [root]);
      const folders = new Set(files.filter((f) => f.endsWith("/SKILL.md") && f.split("/").length === root.split("/").length + 2).map((f) => f.split("/").at(-2)!));
      if (!folders.size) continue;
      const s = slot(skills, c.identity);
      folders.forEach((f) => s.provides.add(`skill:${f}`));
      agents.filter((a) => a.skillRoots.project.some((r) => r.path === root)).forEach((a) => s.agents.add(a.id));
    }
    for (const file of mcpFiles) {
      if (!(await tracked(c.path, [file])).includes(file)) continue;
      const s = slot(servers, c.identity);
      for (const n of mcpServerNames(readJson(join(c.path, file)))) s.provides.add(`mcp:${n}`);
      agents.filter((a) => a.mcp.project === file).forEach((a) => s.agents.add(a.id));
    }
  }
  const add = (m: typeof skills, prefix: string, spec: ControlSpec) => {
    for (const [id, v] of m) {
      if (!v.provides.size) continue;
      out[`${prefix}:${id}`] = {
        owner: `repo team, committed to ${id}`, agents: uniq([...v.agents]), scope: `repo:${id}`,
        provides: uniq([...v.provides]), control: spec.text,
      };
    }
  };
  add(skills, "repo-skills", CONTROLS.repoSkills);
  add(servers, "repo-mcp", CONTROLS.repoMcp);
}

export async function discoverExternal(device: Device, opts: ExternalOptions = {}): Promise<ExternalEntries> {
  const env = opts.env ?? process.env;
  const out: ExternalEntries = {};
  const skip = (agent: string) => new Set(opts.managedPlugins?.[agent] ?? []);
  const aliases = opts.sourceAliases ?? {};
  addPlugins(out, "claude", claudePlugins(
    opts.pluginsFile ?? join(envDir(env, "CLAUDE_CONFIG_DIR", join(homedir(), ".claude")), "plugins", "installed_plugins.json"),
    opts.managedSettingsFile ?? managedSettingsPath(opts.platform ?? process.platform),
    skip("claude"),
  ), aliases);
  addPlugins(out, "codex", codexPlugins(envDir(env, "CODEX_HOME", join(homedir(), ".codex")), skip("codex")), aliases);
  await connectors(opts.run ?? runCommand, opts.previous ?? {}, out);
  await repos(env, opts.checkouts ?? (await discoverCheckouts(device)), out);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
