import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, envDir, type Env } from "./agents/registry.js";
import { discoverCheckouts, expandHome, type Checkout, type Device } from "./device.js";
import { runCommand, type Runner } from "./exec.js";
import { runGit } from "./git.js";
import type { DeviceInventory, PluginEntry } from "./inventory.js";
import type { External, Rule, Verb } from "./policy/types.js";

export type ExternalEntries = Record<string, External>;

export interface ExternalOptions {
  env?: Env;
  platform?: NodeJS.Platform;
  pluginsFile?: string;
  managedSettingsFile?: string;
  run?: Runner;
  checkouts?: Checkout[];
  previous?: Record<string, Readonly<External>>;
  sourcePlugins?: string[];
  now?: Date;
}

// Entry ids: plugin:<name>, connector:<name>, repo-skills:<identity>, repo-mcp:<identity>.
interface ControlSpec {
  text: string;
  allows: readonly Verb[];
  sourceKind: string;
  ownerAction: string;
}

export const CONTROLS = {
  plugin: { text: "none", allows: ["use_plugin"], sourceKind: "org plugin", ownerAction: "Ask the org administrator to change the plugin policy" },
  connector: {
    text: 'off for all (connectors = "off")', allows: [], sourceKind: "connector",
    ownerAction: 'Set connectors = "off" under [agents.claude], or remove the connector in claude.ai',
  },
  repoSkills: {
    text: "personal copy wins a name clash; otherwise none", allows: [], sourceKind: "team-committed skill",
    ownerAction: "Ask the repo owners to change the committed skill, or add a personal skill of the same name",
  },
  repoMcp: { text: "none", allows: [], sourceKind: "team-committed MCP server", ownerAction: "Ask the repo owners to change the committed .mcp.json" },
} as const satisfies Record<string, ControlSpec>;

const BY_PREFIX: Record<string, ControlSpec> = {
  "plugin:": CONTROLS.plugin,
  "connector:": CONTROLS.connector,
  "repo-skills:": CONTROLS.repoSkills,
  "repo-mcp:": CONTROLS.repoMcp,
};
const specFor = (key: string) => Object.entries(BY_PREFIX).find(([p]) => key.startsWith(p))?.[1];

export interface Refusal {
  reason_code: "external_read_only";
  entry: string;
  owner: string;
  item: string;
  verb: Verb;
  source_kind: string;
  owner_action: string;
}

export function checkControl(rule: Rule, entries: Record<string, Readonly<External>>, owned: ReadonlySet<string> = new Set()): Refusal | null {
  for (const item of rule.items) {
    if (owned.has(item)) continue;
    for (const key of Object.keys(entries).sort()) {
      const e = entries[key]!;
      const spec = specFor(key);
      if (!e.provides.includes(item) || !spec) continue;
      if (spec.allows.includes(rule.verb) && (rule.verb !== "use_plugin" || key.startsWith("plugin:"))) continue;
      return {
        reason_code: "external_read_only", entry: key, owner: e.owner ?? "", item, verb: rule.verb,
        source_kind: spec.sourceKind, owner_action: spec.ownerAction,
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

function pluginContents(dir: string | null, manifest: string | null): { skills: string[]; mcp: string[] } {
  if (!dir) return { skills: [], mcp: [] };
  const skills = dirs(join(dir, "skills")).filter((s) => hasFile(join(dir, "skills", s, "SKILL.md")));
  const declared = manifest ? obj(readJson(join(dir, manifest))).mcpServers : undefined;
  const fromManifest = typeof declared === "string" ? mcpServerNames(readJson(join(dir, declared)), true) : Object.keys(obj(declared));
  return { skills: uniq(skills), mcp: uniq([...mcpServerNames(readJson(join(dir, ".mcp.json")), true), ...fromManifest]) };
}

function plugins(opts: Required<Pick<ExternalOptions, "pluginsFile" | "managedSettingsFile">> & { skip?: ReadonlySet<string> }, out: ExternalEntries) {
  const managed = new Set(
    Object.entries(obj(obj(readJson(opts.managedSettingsFile)).enabledPlugins)).filter(([, v]) => v === true).map(([k]) => pluginName(k)),
  );
  const installed = obj(obj(readJson(opts.pluginsFile)).plugins);
  const found = new Map<string, { provides: string[]; scopes: Set<string> }>();
  for (const [key, installs] of Object.entries(installed)) {
    const name = pluginName(key);
    if (opts.skip?.has(name)) continue;
    const cur = found.get(name) ?? { provides: [], scopes: new Set<string>() };
    for (const inst of Array.isArray(installs) ? installs : []) {
      const i = obj(inst);
      if (typeof i.scope === "string") cur.scopes.add(i.scope);
      if (typeof i.installPath !== "string") continue;
      const c = pluginContents(i.installPath, CLAUDE_MANIFEST);
      cur.provides.push(...c.skills.map((s) => `skill:${name}:${s}`), ...c.mcp.map((m) => `mcp:${m}`));
    }
    found.set(name, cur);
  }
  for (const name of managed) if (!found.has(name) && !opts.skip?.has(name)) found.set(name, { provides: [], scopes: new Set() });
  for (const [name, f] of found) {
    const isManaged = managed.has(name);
    out[`plugin:${name}`] = {
      owner: isManaged ? "organization, managed settings" : "user, installed plugin",
      agents: ["claude"],
      scope: isManaged ? "everywhere" : f.scopes.has("user") ? "user" : "project",
      provides: uniq(f.provides),
      control: CONTROLS.plugin.text,
    };
  }
}

const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";
const CODEX_MANIFEST = ".codex-plugin/plugin.json";
const str = (v: unknown) => (typeof v === "string" ? v : null);
const lastSegment = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

function plugin(agent: PluginEntry["agent"], id: string, at: Pick<PluginEntry, "scope" | "projects" | "enabled" | "installPath">, manifest: string): PluginEntry {
  const i = id.indexOf("@");
  return {
    agent, id, name: i > 0 ? id.slice(0, i) : id, marketplace: i > 0 ? id.slice(i + 1) : null, ...at,
    projects: uniq(at.projects), ...pluginContents(at.installPath, manifest),
  };
}

function claudePlugins(installedFile: string, settingsFile: string): PluginEntry[] {
  const enabled = obj(obj(readJson(settingsFile)).enabledPlugins);
  return Object.entries(obj(obj(readJson(installedFile)).plugins)).map(([id, installs]) => {
    const list = (Array.isArray(installs) ? installs : []).map(obj);
    const user = list.find((i) => i.scope === "user");
    return plugin("claude", id, {
      scope: user || !list.length ? "user" : "project",
      projects: list.filter((i) => i !== user).flatMap((i) => str(i.projectPath) ?? []),
      enabled: enabled[id] === true,
      installPath: str(user?.installPath) ?? list.map((i) => str(i.installPath)).find((p) => p !== null) ?? null,
    }, CLAUDE_MANIFEST);
  });
}

function codexPlugins(dir: string): PluginEntry[] {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(readFileSync(join(dir, "config.toml"), "utf8")) as Record<string, unknown>;
  } catch {
    return [];
  }
  return Object.entries(obj(doc.plugins)).map(([id, v]) => {
    const [name, marketplace] = [id.split("@")[0]!, id.split("@")[1]];
    const base = marketplace ? join(dir, "plugins", "cache", marketplace, name) : null;
    const version = base ? dirs(base).sort().at(-1) : undefined;
    return plugin("codex", id, {
      scope: "user", projects: [], enabled: obj(v).enabled !== false, installPath: base && version ? join(base, version) : null,
    }, CODEX_MANIFEST);
  });
}

const NPM_SOURCE = /^npm:((?:@[^/@]+\/)?[^/@]+)/;
const PI_FILTERS = ["extensions", "skills", "prompts", "themes"] as const;

// git:github.com/o/r@ref, https://github.com/o/r.git and ssh://git@github.com/o/r all install under git/github.com/o/r.
function gitRepoPath(source: string): string | null {
  const m = /^(?:git:|https?:\/\/|ssh:\/\/)(.+)$/.exec(source);
  if (!m) return null;
  let rest = m[1]!.replace(/^[^@/]+@/, "").replace(/^([^/:]+):/, "$1/");
  const at = rest.indexOf("@", rest.lastIndexOf("/"));
  if (at >= 0) rest = rest.slice(0, at);
  return rest.replace(/\.git$/, "");
}

function piPackage(dir: string, raw: unknown): PluginEntry | null {
  const o = typeof raw === "string" ? { source: raw } : obj(raw);
  const source = str(o.source);
  if (!source) return null;
  const npm = NPM_SOURCE.exec(source)?.[1];
  const git = npm ? null : gitRepoPath(source);
  const local = npm || git ? null : /^([A-Za-z]:[\\/]|[\\/])/.test(source) ? source : join(dir, source);
  const path = npm ? join(dir, "npm", "node_modules", ...npm.split("/")) : git ? join(dir, "git", ...git.split("/")) : local!;
  const installPath = existsSync(path) ? path : null;
  const pkgName = local && installPath ? str(obj(readJson(join(installPath, "package.json"))).name) : null;
  return {
    agent: "pi", id: source, name: lastSegment(npm ?? git ?? pkgName ?? source), marketplace: null, scope: "user", projects: [],
    enabled: !PI_FILTERS.every((k) => Array.isArray(o[k]) && (o[k] as unknown[]).length === 0),
    installPath, ...pluginContents(installPath, null),
  };
}

function piPlugins(dir: string): PluginEntry[] {
  const pkgs = obj(readJson(join(dir, "settings.json"))).packages;
  return (Array.isArray(pkgs) ? pkgs : []).flatMap((p) => piPackage(dir, p) ?? []);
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

async function repos(env: Env, checkouts: Checkout[], previous: Record<string, Readonly<External>>, out: ExternalEntries) {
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
  // A scan scoped to one checkout keeps what earlier scans saw in the others.
  const scanned = new Set(checkouts.map((c) => c.identity));
  for (const [k, v] of Object.entries(previous)) {
    const id = /^repo-(?:skills|mcp):(.+)$/.exec(k)?.[1];
    if (id && !scanned.has(id)) out[k] = { ...v };
  }
}

export async function discoverExternal(device: Device, opts: ExternalOptions = {}): Promise<ExternalEntries> {
  const env = opts.env ?? process.env;
  const out: ExternalEntries = {};
  plugins({
    pluginsFile: opts.pluginsFile ?? join(envDir(env, "CLAUDE_CONFIG_DIR", join(homedir(), ".claude")), "plugins", "installed_plugins.json"),
    managedSettingsFile: opts.managedSettingsFile ?? managedSettingsPath(opts.platform ?? process.platform),
    skip: new Set(opts.sourcePlugins),
  }, out);
  await connectors(opts.run ?? runCommand, opts.previous ?? {}, out);
  await repos(env, opts.checkouts ?? (await discoverCheckouts(device)), opts.previous ?? {}, out);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export async function discoverInventory(device: Device, opts: ExternalOptions = {}): Promise<DeviceInventory> {
  const env = opts.env ?? process.env;
  const claudeDir = expandHome(envDir(env, "CLAUDE_CONFIG_DIR", join(homedir(), ".claude")));
  const plugins = [
    ...claudePlugins(opts.pluginsFile ?? join(claudeDir, "plugins", "installed_plugins.json"), join(claudeDir, "settings.json")),
    ...codexPlugins(expandHome(envDir(env, "CODEX_HOME", join(homedir(), ".codex")))),
    ...piPlugins(expandHome(envDir(env, "PI_CODING_AGENT_DIR", join(homedir(), ".pi", "agent")))),
  ];
  return { device: device.device, observedAt: (opts.now ?? new Date()).toISOString(), plugins, external: await discoverExternal(device, opts) };
}
