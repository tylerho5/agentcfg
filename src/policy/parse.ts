import { parse as parseToml } from "smol-toml";
import { builtinAgents } from "../agents/registry.js";
import { POLICY_FILE } from "../name.js";
import {
  BUILTIN_AGENT_IDS, MCP_COMMON_KEYS, NATIVE_AGENTS, PolicyError, VERBS, emptyPolicy, parseItemId,
  type AgentDef, type External, type McpDef, type OAuthDef, type Policy, type Rule, type SkillSettings, type SourceDef, type SourceMode,
  type Target, type Verb,
} from "./types.js";

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);

// A2: the external plugin entry that provides a plugin skill, by plain or qualified id.
export function pluginProvider(external: Record<string, Readonly<External>>, item: string): string | null {
  const parsed = parseItemId(item);
  if (parsed?.kind !== "skill") return null;
  for (const [id, entry] of Object.entries(external)) {
    if (!id.startsWith("plugin:")) continue;
    const plugin = id.slice("plugin:".length);
    if (entry.provides.includes(item) || entry.provides.includes(`skill:${plugin}:${parsed.name}`)) return id;
  }
  return null;
}
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
type Kind = "string" | "boolean" | "strings";
const KIND_TEXT: Record<Kind, string> = { string: "a string", boolean: "a boolean", strings: "an array of strings" };
const KIND_OK: Record<Kind, (v: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  boolean: (v) => typeof v === "boolean",
  strings: isStrings,
};

function field<K extends Kind>(
  t: Table, key: string, kind: K, loc: string, err: (l: string, m: string) => void,
): (K extends "string" ? string : K extends "boolean" ? boolean : string[]) | undefined {
  const v = t[key];
  if (v === undefined) return undefined;
  if (KIND_OK[kind](v)) return v as never;
  err(loc, `${key} must be ${KIND_TEXT[kind]}`);
  return undefined;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
// Names that mark a credential. Shared with the repo-URL redaction in `install.ts` so a name the classifier
// knows is never printed.
export const CREDENTIAL_WORDS = ["token", "key", "secret", "password", "auth", "credential", "cookie"];
const SECRET_WORD = new RegExp(CREDENTIAL_WORDS.join("|"), "i");
const AUTH_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;

const opaqueSegment = (seg: string) => seg.length >= 20 && /[A-Za-z]/.test(seg) && /\d/.test(seg);

const credentialName = (name: string) => SECRET_WORD.test(name) || AUTH_HEADER.test(name);

// "name=value" pairs whose name is credential-marked, in a query string or a fragment.
const credentialParams = (text: string): boolean =>
  text.split(/[&;]/).some((p) => {
    const eq = p.indexOf("=");
    return eq > 0 && eq < p.length - 1 && credentialName(p.slice(0, eq));
  });

// An assignment name is a credential when its last `_`, `-` or `.` segment ends in a credential word, so
// `API_KEY` and `GITHUB_TOKEN` count and `KEYSTORE_PATH`, `AUTH_MODE` and `AUTHOR` do not.
const ASSIGNMENT_CREDENTIAL_NAME = new RegExp(`(?:${CREDENTIAL_WORDS.join("|")})$`, "i");
const assignmentName = (name: string) =>
  ASSIGNMENT_CREDENTIAL_NAME.test(name.split(/[_.-]/).pop()!) || AUTH_HEADER.test(name);

// A KEY=VALUE token: `--env API_KEY=...`, `-e GITHUB_TOKEN=...` or a positional assignment.
const assignmentCredential = (value: string): boolean => {
  const eq = value.indexOf("=");
  return eq > 0 && eq < value.length - 1 && assignmentName(value.slice(0, eq));
};

// A URL carries a credential when it has userinfo, a query string, an opaque path segment or a
// credential-bearing fragment (OAuth puts its token there).
export function urlCredential(value: string): boolean {
  if (!URL_LIKE.test(value)) return false;
  try {
    const u = new URL(value);
    const fragment = u.hash.replace(/^#/, "");
    return Boolean(u.username || u.password) || u.search.length > 1 || u.pathname.split("/").some(opaqueSegment) ||
      credentialParams(fragment) || fragment.split("/").some(opaqueSegment);
  } catch {
    return false;
  }
}

// userinfo, a query string or a fragment. A bare `git@` user on an ssh URL is the transport's login, not a secret.
export function sourceUrlCredential(url: string): boolean {
  if (!URL_LIKE.test(url)) return false;
  try {
    const u = new URL(url);
    const sshLogin = /^(git\+)?ssh:$/.test(u.protocol) && !u.password;
    return Boolean(u.password || (u.username && !sshLogin)) || u.search.length > 1 || u.hash.length > 1;
  } catch {
    return false;
  }
}

const headerCredential = (value: string): boolean => {
  const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*\S/.exec(value.trim());
  return m !== null && credentialName(m[1]!);
};

const flagCredential = (name: string, value: string | undefined): boolean => {
  if (SECRET_WORD.test(name) && value !== undefined && value !== "") return true;
  if (value === undefined) return false;
  if (/^headers?$/i.test(name)) return headerCredential(value) || urlCredential(value) || assignmentCredential(value);
  return urlCredential(value) || assignmentCredential(value);
};

const hasText = (v: unknown): boolean =>
  typeof v === "string" ? v !== "" : Array.isArray(v) ? v.some(hasText) : isTable(v) ? Object.values(v).some(hasText) : false;

// A native key with text under a credential-named key (a header, a token, a clientSecret), or a value the url,
// header or argument checks mark.
export function nativeCredential(v: unknown): boolean {
  if (typeof v === "string") return urlCredential(v) || headerCredential(v) || assignmentCredential(v);
  if (Array.isArray(v)) return v.every((x) => typeof x === "string") ? inlineCredential({ args: v }) : v.some(nativeCredential);
  return isTable(v) && Object.entries(v).some(([k, x]) => (credentialName(k) && hasText(x)) || nativeCredential(x));
}

// A credential a hand edit or another device could bring into the synced policy.
export function inlineCredential(def: { url?: string; args?: string[] }): boolean {
  if (def.url && urlCredential(def.url)) return true;
  const args = def.args ?? [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const m = /^--?([\w.-]+)(?:=(.*))?$/.exec(a);
    if (m) {
      const value = m[2] !== undefined ? m[2] : i + 1 < args.length && !args[i + 1]!.startsWith("-") ? args[i + 1] : undefined;
      if (flagCredential(m[1]!, value)) return true;
      continue;
    }
    if (headerCredential(a) || urlCredential(a) || assignmentCredential(a)) return true;
  }
  return false;
}
const ABSOLUTE = /^(\/[^/\s]+\/|[A-Za-z]:[\\/]|~([\\/]|$)|\\\\[^\\]+\\)/;
export const isAbsolutePath = (v: string): boolean => {
  if (URL_LIKE.test(v)) return false;
  if (ABSOLUTE.test(v)) return true;
  const eq = v.indexOf("=");
  return eq > 0 && isAbsolutePath(v.slice(eq + 1));
};

// A TOML parser message quotes the offending lines, which may hold a credential; keep the line number only
// (the same rule as `parseTomlText` for native files).
const tomlError = (e: unknown): string => {
  const line = (e as { line?: unknown }).line;
  return `invalid TOML${typeof line === "number" ? ` (line ${line})` : ""}`;
};

const SOURCE_ALIAS = /^[a-z0-9][a-z0-9-]*$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const NATIVE_TEXT = NATIVE_AGENTS.join(", ");
const isNativeAgent = (a: string) => (NATIVE_AGENTS as readonly string[]).includes(a);

function readSource(
  alias: string, v: unknown, policy: Policy, sourceSkills: Record<string, string[] | null>, report: (l: string, m: string) => void,
): SourceDef | undefined {
  const loc = `sources.${alias}`;
  if (!SOURCE_ALIAS.test(alias)) { report(loc, "alias must be lowercase letters, digits and hyphens"); return undefined; }
  if (!isTable(v)) { report(loc, "expected a table"); return undefined; }
  let bad = false;
  const err = (l: string, m: string) => { bad = true; report(l, m); };

  const repo = field(v, "repo", "string", loc, err);
  if (v.repo === undefined) err(loc, "repo is required");
  else if (repo !== undefined && sourceUrlCredential(repo)) err(loc, "repo carries a credential; use the device's git authentication instead");
  const ref = field(v, "ref", "string", loc, err) ?? "main";
  const follow = field(v, "follow", "boolean", loc, err) ?? false;
  const pin = field(v, "pin", "string", loc, err);
  if (v.pin === undefined) err(loc, "pin is required");
  else if (pin !== undefined && !FULL_SHA.test(pin)) err(loc, "pin must be a full commit sha (40 hex characters)");
  const skillsPath = field(v, "skills_path", "string", loc, err) ?? "skills";
  if (/^([\\/]|[A-Za-z]:)/.test(skillsPath) || skillsPath.split(/[\\/]/).includes("..")) {
    err(loc, "skills_path must be a relative path inside the repo");
  }
  const pick = field(v, "pick", "strings", loc, err);
  const adopt = field(v, "adopt", "boolean", loc, err) ?? false;

  const knownAgents = new Set([...BUILTIN_AGENT_IDS.filter((a) => a !== "generic"), ...Object.keys(policy.agents)]);
  const modes: Record<string, SourceMode> = {};
  if (v.modes !== undefined) {
    if (!isTable(v.modes)) err(loc, "modes must be a table of agent = flat or native");
    else {
      for (const [agent, mode] of Object.entries(v.modes)) {
        if (mode !== "flat" && mode !== "native") err(loc, `mode for ${agent} must be flat or native`);
        else if (mode === "native" && !isNativeAgent(agent)) err(loc, `native mode is only available for ${NATIVE_TEXT}, not ${agent}`);
        else if (!knownAgents.has(agent)) err(loc, `unknown agent "${agent}" in modes`);
        else modes[agent] = mode;
      }
    }
  }
  const native: Record<string, string> = {};
  if (v.native !== undefined) {
    if (!isTable(v.native) || !Object.values(v.native).every((x) => typeof x === "string")) {
      err(loc, "native must be a table of agent = id");
    } else {
      for (const [agent, id] of Object.entries(v.native) as [string, string][]) {
        if (!isNativeAgent(agent)) err(loc, `native ids exist only for ${NATIVE_TEXT}, not ${agent}`);
        else native[agent] = id;
      }
    }
  }
  if (bad) return undefined;

  const def: SourceDef = {
    repo: repo!, ref, follow, pin: pin!, skillsPath, modes, native, adopt,
    skills: alias in sourceSkills ? sourceSkills[alias]! : pick ?? null,
  };
  if (pick !== undefined) def.pick = pick;
  return def;
}

// Native modes exist only for built-in agents, so their registry entries decide which can toggle a plugin per checkout.
const pluginToggleAgents = (): ReadonlySet<string> =>
  new Set(Object.values(builtinAgents()).filter((d) => d.pluginToggle).map((d) => d.id));

export function parsePolicy(
  text: string, libraryNames: string[], sourceSkills: Record<string, string[] | null> = {},
  external: Record<string, Readonly<External>> = {}, pluginToggles: ReadonlySet<string> = pluginToggleAgents(),
): { policy: Policy; errors: PolicyError[] } {
  const policy = emptyPolicy();
  const errors: PolicyError[] = [];
  const err = (location: string, message: string) => errors.push(new PolicyError(message, location));

  let doc: Table;
  try {
    doc = parseToml(text) as Table;
  } catch (e) {
    err(POLICY_FILE, tomlError(e));
    return { policy, errors };
  }

  checkPaths(doc, "", err);
  const library = new Set(libraryNames);

  const tableOf = (key: string) => {
    const v = doc[key];
    if (v === undefined) return {};
    if (!isTable(v)) { err(key, `[${key}] must be a table`); return {}; }
    return v;
  };

  for (const [name, v] of Object.entries(tableOf("skills"))) {
    if (!isTable(v)) { err(`skills.${name}`, "expected an inline table"); continue; }
    const s: SkillSettings = {};
    for (const k of ["invocation", "lifecycle", "since"] as const) {
      const x = field(v, k, "string", `skills.${name}`, err);
      if (x !== undefined) s[k] = x;
    }
    policy.skills[name] = s;
  }

  for (const [name, v] of Object.entries(tableOf("mcp"))) {
    const loc = `mcp.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    const d: McpDef = {};
    const command = field(v, "command", "string", loc, err);
    const url = field(v, "url", "string", loc, err);
    const sensitive = field(v, "sensitive", "boolean", loc, err);
    const args = field(v, "args", "strings", loc, err);
    const skills = field(v, "skills", "strings", loc, err);
    if (command !== undefined) d.command = command;
    if (url !== undefined) d.url = url;
    if (sensitive !== undefined) d.sensitive = sensitive;
    if (args !== undefined) d.args = args;
    if (skills !== undefined) d.skills = skills;
    if (v.env !== undefined) {
      if (isStrings(v.env) && v.env.every((n) => ENV_NAME.test(n))) d.env = v.env;
      else err(loc, "env must be an array of environment variable names, never values");
    }
    if (v.oauth !== undefined) {
      const o = readOAuth(v.oauth, `${loc}.oauth`, err);
      if (o) d.oauth = o;
      if (url === undefined) err(loc, "oauth applies only to url servers");
    }
    if (v.native !== undefined) {
      const n = readNative(v.native, `${loc}.native`, err);
      if (n) d.native = n;
    }
    if (inlineCredential(d)) err(loc, "contains a credential value; reference it through an env var name instead");
    policy.mcp[name] = d;
  }

  for (const [name, v] of Object.entries(tableOf("bundles"))) {
    if (!isStrings(v)) { err(`bundles.${name}`, "expected an array of skill names"); continue; }
    policy.bundles[name] = v;
    for (const s of v) if (!library.has(s)) err(`bundles.${name}`, `unknown skill "${s}"`);
  }

  for (const [name, v] of Object.entries(tableOf("agents"))) {
    const loc = `agents.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    const { extends: _e, connectors: _c, mcp, ...extra } = v;
    const a: AgentDef = { extra };
    const ext = field(v, "extends", "string", loc, err);
    const connectors = field(v, "connectors", "string", loc, err);
    if (ext !== undefined) a.extends = ext;
    if (connectors !== undefined) a.connectors = connectors;
    if (mcp !== undefined) {
      if (isTable(mcp)) {
        a.mcp = {};
        const file = field(mcp, "file", "string", `${loc}.mcp`, err);
        const format = field(mcp, "format", "string", `${loc}.mcp`, err);
        const ignore = field(mcp, "ignore", "strings", `${loc}.mcp`, err);
        if (file !== undefined) a.mcp.file = file;
        if (format !== undefined) a.mcp.format = format;
        if (ignore !== undefined) a.mcp.ignore = ignore;
      } else err(loc, "mcp must be a table");
    }
    if (!a.extends && !(BUILTIN_AGENT_IDS as readonly string[]).includes(name)) {
      err(loc, `unknown agent "${name}"; set extends = "generic" to define a new one`);
    }
    policy.agents[name] = a;
  }

  const agentIds = new Set<string>([...BUILTIN_AGENT_IDS, ...Object.keys(policy.agents)]);
  for (const [name, d] of Object.entries(policy.mcp)) {
    for (const a of Object.keys(d.native ?? {})) if (!agentIds.has(a)) err(`mcp.${name}.native`, `unknown agent "${a}"`);
  }

  for (const [name, v] of Object.entries(tableOf("targets"))) {
    const t = readTarget(v, `targets.${name}`, err);
    if (t) policy.targets[name] = t;
  }

  for (const [name, v] of Object.entries(tableOf("exports"))) {
    if (!isTable(v) || !Object.values(v).every((x) => typeof x === "string")) {
      err(`exports.${name}`, "expected a table of skill = mode");
      continue;
    }
    policy.exports[name] = v as Record<string, string>;
  }

  for (const [alias, v] of Object.entries(tableOf("sources"))) {
    const def = readSource(alias, v, policy, sourceSkills, err);
    if (def) policy.sources[alias] = def;
  }

  const seenIds = new Set<string>();
  const rules = doc.rule;
  if (rules !== undefined && !Array.isArray(rules)) err("rule", "[[rule]] must be an array of tables");
  (Array.isArray(rules) ? rules : []).forEach((raw, i) => {
    const rule = readRule(raw, i, policy, library, external, pluginToggles, seenIds, err);
    if (rule) policy.rules.push(rule);
  });

  return { policy, errors };
}

function readNative(v: unknown, loc: string, err: (l: string, m: string) => void): McpDef["native"] {
  if (!isTable(v) || !Object.values(v).every(isTable)) { err(loc, "native must be a table of agent tables"); return undefined; }
  let ok = true;
  for (const [agent, t] of Object.entries(v) as [string, Table][]) {
    const clash = Object.keys(t).filter((k) => MCP_COMMON_KEYS.includes(k)).sort();
    if (clash.length) {
      ok = false;
      err(`${loc}.${agent}`, `${clash.join(", ")} ${clash.length === 1 ? "is a common field" : "are common fields"}; set ${clash.length === 1 ? "it" : "them"} on the server itself`);
    }
    if (nativeCredential(Object.fromEntries(Object.entries(t).filter(([k]) => !clash.includes(k))))) {
      ok = false;
      err(`${loc}.${agent}`, "contains a credential value; reference it through an env var name instead");
    }
  }
  return ok ? (v as McpDef["native"]) : undefined;
}

const OAUTH_KEYS = ["client_id", "callback_port", "scopes", "client_secret"];

function readOAuth(v: unknown, loc: string, err: (l: string, m: string) => void): OAuthDef | undefined {
  if (!isTable(v)) { err(loc, "oauth must be a table"); return undefined; }
  const o: OAuthDef = {};
  for (const k of Object.keys(v).filter((k) => !OAUTH_KEYS.includes(k)).sort()) err(loc, `unknown field ${k}; use ${OAUTH_KEYS.join(", ")}`);
  const id = field(v, "client_id", "string", loc, err);
  const scopes = field(v, "scopes", "strings", loc, err);
  if (id !== undefined) o.client_id = id;
  if (scopes !== undefined) o.scopes = scopes;
  const port = v.callback_port;
  if (port !== undefined) {
    if (Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536) o.callback_port = port as number;
    else err(loc, "callback_port must be a port number");
  }
  if (v.client_secret !== undefined) {
    if (typeof v.client_secret === "string" && ENV_NAME.test(v.client_secret)) o.client_secret = v.client_secret;
    else err(loc, "client_secret must be the name of a stored credential, never its value");
  }
  return o;
}

function readTarget(v: unknown, loc: string, err: (l: string, m: string) => void): Target | undefined {
  if (!isTable(v)) { err(loc, "expected a table with repos and/or agents"); return undefined; }
  const t: Target = {};
  if (v.repos !== undefined) {
    if (typeof v.repos === "string" || isStrings(v.repos)) t.repos = v.repos;
    else err(loc, "repos must be a string or an array of strings");
  }
  if (v.agents !== undefined) {
    if (isStrings(v.agents)) t.agents = v.agents;
    else err(loc, "agents must be an array of strings");
  }
  return t;
}

function readRule(
  raw: unknown, index: number, policy: Policy, library: Set<string>, external: Record<string, Readonly<External>>,
  pluginToggles: ReadonlySet<string>, seenIds: Set<string>, err: (l: string, m: string) => void,
): Rule | undefined {
  if (!isTable(raw)) { err(`rule ${index + 1}`, "expected a table"); return undefined; }
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const loc = `rule ${index + 1}${id ? ` (${id})` : ""}`;
  if (raw.id !== undefined && id === undefined) { err(loc, "id must be a string"); return undefined; }
  if (id !== undefined && seenIds.has(id)) { err(loc, `duplicate rule id "${id}"`); return undefined; }

  const verbs = VERBS.filter((v) => raw[v] !== undefined);
  if (verbs.length !== 1) { err(loc, `needs exactly one of ${VERBS.join(", ")}`); return undefined; }
  const verb: Verb = verbs[0]!;
  const items = raw[verb];
  if (!isStrings(items)) { err(loc, `${verb} must be an array of item ids`); return undefined; }

  const sources = Object.values(policy.sources);
  const sourceKnown = (name: string) => sources.some((d) => d.skills === null || d.skills.includes(name));

  let ok = true;
  for (const item of items) {
    const parsed = parseItemId(item);
    if (!parsed) { err(loc, `bad item id "${item}"; use skill:, mcp:, bundle:, source: or plugin:`); ok = false; continue; }
    if (parsed.kind === "skill" && !parsed.name.includes(":") && !library.has(parsed.name) && !sourceKnown(parsed.name)) {
      // A2: a use_plugin skill may live only in an external plugin; the plugin provides it.
      if (!(verb === "use_plugin" && pluginProvider(external, item))) {
        err(loc, `unknown skill ${item}`);
        ok = false;
      }
    }
    if (parsed.kind === "bundle" && !(parsed.name in policy.bundles)) {
      err(loc, `unknown bundle ${item}`);
      ok = false;
    }
    if (parsed.kind === "source" && !(parsed.name in policy.sources)) {
      err(loc, `unknown source ${item}`);
      ok = false;
    }
  }

  let to: string | Target;
  let target: Target | undefined;
  if (typeof raw.to === "string") {
    to = raw.to;
    target = policy.targets[to];
    if (!target) { err(loc, `unknown target "${to}"`); return undefined; }
  } else {
    target = readTarget(raw.to, loc, err);
    if (!target) return undefined;
    to = target;
  }

  if (ok) ok = checkNativeRule(verb, items, target, policy, pluginToggles, loc, err);

  if (verb === "give" && (target.repos === undefined || target.repos === "*" || (Array.isArray(target.repos) && target.repos.includes("*")))) {
    for (const item of items) {
      const parsed = parseItemId(item);
      if (parsed?.kind === "mcp" && policy.mcp[parsed.name]?.sensitive) {
        err(loc, `sensitive server ${item} cannot be given to repos = "*"`);
        ok = false;
      }
    }
  }

  if (!ok) return undefined;
  const rule: Rule = { verb, items, to };
  if (id !== undefined) {
    rule.id = id;
    seenIds.add(id);
  }
  return rule;
}

const wholeRepos = (t: Target) =>
  t.repos === undefined || t.repos === "*" || (Array.isArray(t.repos) && t.repos.includes("*"));

// A native source is delivered by the agent's own install: no per-skill rule can reach it, and a repo-scoped rule
// for the whole source needs the agent's plugin toggle.
function checkNativeRule(
  verb: Verb, items: string[], target: Target, policy: Policy, pluginToggles: ReadonlySet<string>, loc: string,
  err: (l: string, m: string) => void,
): boolean {
  const defaults = BUILTIN_AGENT_IDS.filter((a) => a !== "generic");
  let ok = true;
  for (const item of items) {
    const parsed = parseItemId(item);
    const defs = parsed?.kind === "source" ? [policy.sources[parsed.name]]
      : parsed?.kind === "skill" && verb === "deny" ? Object.values(policy.sources).filter((d) => d.skills?.includes(parsed.name))
      : [];
    for (const def of defs) {
      if (!def || (parsed?.kind === "source" && wholeRepos(target))) continue;
      const agents = target.agents ?? [...new Set([...Object.keys(def.modes), ...defaults])];
      const agent = agents.find((a) => def.modes[a] === "native" && !(parsed?.kind === "source" && pluginToggles.has(a)));
      if (!agent) continue;
      err(loc, `${item} is delivered natively in ${agent}, so this rule cannot narrow it; switch ${agent} to flat mode for per-repo or per-skill control`);
      ok = false;
      break;
    }
  }
  return ok;
}

function checkPaths(v: unknown, loc: string, err: (l: string, m: string) => void): void {
  if (typeof v === "string") {
    if (isAbsolutePath(v)) err(loc, `absolute path "${v}"; use {home}/... instead`);
  } else if (Array.isArray(v)) {
    v.forEach((x) => checkPaths(x, loc, err));
  } else if (isTable(v)) {
    for (const [k, x] of Object.entries(v)) checkPaths(x, loc ? `${loc}.${k}` : k, err);
  }
}
