import { parse as parseToml } from "smol-toml";
import {
  BUILTIN_AGENT_IDS, PolicyError, VERBS, emptyPolicy, parseItemId,
  type AgentDef, type External, type McpDef, type Policy, type Rule, type SkillSettings, type Target, type Verb,
} from "./types.js";

type Table = Record<string, unknown>;

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/]|~([\\/]|$))/;

export function parsePolicy(text: string, libraryNames: string[]): { policy: Policy; errors: PolicyError[] } {
  const policy = emptyPolicy();
  const errors: PolicyError[] = [];
  const err = (location: string, message: string) => errors.push(new PolicyError(message, location));

  let doc: Table;
  try {
    doc = parseToml(text) as Table;
  } catch (e) {
    err("agentcfg.toml", `invalid TOML: ${(e as Error).message}`);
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
    for (const k of ["invocation", "lifecycle", "since"] as const) if (typeof v[k] === "string") s[k] = v[k];
    policy.skills[name] = s;
  }

  for (const [name, v] of Object.entries(tableOf("mcp"))) {
    const loc = `mcp.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    const d: McpDef = {};
    if (typeof v.command === "string") d.command = v.command;
    if (typeof v.url === "string") d.url = v.url;
    if (typeof v.sensitive === "boolean") d.sensitive = v.sensitive;
    if (isStrings(v.args)) d.args = v.args;
    if (isStrings(v.skills)) d.skills = v.skills;
    if (v.env !== undefined) {
      if (isStrings(v.env) && v.env.every((n) => ENV_NAME.test(n))) d.env = v.env;
      else err(loc, "env must be an array of environment variable names, never values");
    }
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
    const { extends: ext, connectors, mcp, ...extra } = v;
    const a: AgentDef = { extra };
    if (typeof ext === "string") a.extends = ext;
    if (typeof connectors === "string") a.connectors = connectors;
    if (isTable(mcp)) {
      a.mcp = {};
      if (typeof mcp.file === "string") a.mcp.file = mcp.file;
      if (typeof mcp.format === "string") a.mcp.format = mcp.format;
    }
    if (!a.extends && !(BUILTIN_AGENT_IDS as readonly string[]).includes(name)) {
      err(loc, `unknown agent "${name}"; set extends = "generic" to define a new one`);
    }
    policy.agents[name] = a;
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

  for (const [name, v] of Object.entries(tableOf("external"))) {
    const loc = `external.${name}`;
    if (!isTable(v)) { err(loc, "expected a table"); continue; }
    const e: External = {
      agents: isStrings(v.agents) ? v.agents : [],
      provides: isStrings(v.provides) ? v.provides : [],
    };
    for (const k of ["owner", "scope", "control"] as const) if (typeof v[k] === "string") e[k] = v[k];
    policy.external[name] = Object.freeze(e);
  }

  const rules = doc.rule;
  if (rules !== undefined && !Array.isArray(rules)) err("rule", "[[rule]] must be an array of tables");
  (Array.isArray(rules) ? rules : []).forEach((raw, i) => {
    const rule = readRule(raw, i, policy, library, err);
    if (rule) policy.rules.push(rule);
  });

  return { policy, errors };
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
  raw: unknown, index: number, policy: Policy, library: Set<string>, err: (l: string, m: string) => void,
): Rule | undefined {
  const id = isTable(raw) && typeof raw.id === "string" ? raw.id : undefined;
  const loc = `rule ${index + 1}${id ? ` (${id})` : ""}`;
  if (!isTable(raw)) { err(loc, "expected a table"); return undefined; }

  const verbs = VERBS.filter((v) => raw[v] !== undefined);
  if (verbs.length !== 1) { err(loc, `needs exactly one of ${VERBS.join(", ")}`); return undefined; }
  const verb: Verb = verbs[0]!;
  const items = raw[verb];
  if (!isStrings(items)) { err(loc, `${verb} must be an array of item ids`); return undefined; }

  let ok = true;
  for (const item of items) {
    const parsed = parseItemId(item);
    if (!parsed) { err(loc, `bad item id "${item}"; use skill:, mcp: or bundle:`); ok = false; continue; }
    if (parsed.kind === "skill" && !parsed.name.includes(":") && !library.has(parsed.name)) {
      err(loc, `unknown skill ${item}`);
      ok = false;
    }
    if (parsed.kind === "bundle" && !(parsed.name in policy.bundles)) {
      err(loc, `unknown bundle ${item}`);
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
  if (id) rule.id = id;
  return rule;
}

function checkPaths(v: unknown, loc: string, err: (l: string, m: string) => void): void {
  if (typeof v === "string") {
    if (!URL_LIKE.test(v) && ABSOLUTE.test(v)) err(loc, `absolute path "${v}"; use {home}/... instead`);
  } else if (Array.isArray(v)) {
    v.forEach((x) => checkPaths(x, loc, err));
  } else if (isTable(v)) {
    for (const [k, x] of Object.entries(v)) checkPaths(x, loc ? `${loc}.${k}` : k, err);
  }
}
