import { ruleId } from "./edit.js";
import { normalizeRemote, repoMatches } from "../identity.js";
import { BUILTIN_AGENT_IDS, parseItemId } from "./types.js";
import type { Policy, Rule, SourceMode, Target, Verb } from "./types.js";

export interface RuleRef {
  id: string;
  verb: Verb;
  items: string[];
  to: string | Target;
}

export interface Explanation {
  visible: boolean;
  decidedBy: RuleRef[];
  blockedGrants: RuleRef[];
  retired?: boolean;
  undefinedMcp?: boolean;
  // a plugin cell no rule matches: agentcfg leaves the agent's own state alone
  observed?: boolean;
}

export interface Effective {
  skills: string[];
  mcp: string[];
  usePlugin: string[];
  undefinedMcp: string[];
  sources: string[];
  plugins: { on: string[]; off: string[] };
}

export interface Cell {
  on: boolean;
  decidedBy: RuleRef[];
}

export interface Matrix {
  columns: string[];
  rows: { item: string; cells: Cell[] }[];
}

const MATRIX_BUILTIN_AGENTS = BUILTIN_AGENT_IDS.filter((a) => a !== "generic");

export function expandItems(p: Policy, items: string[]): string[] {
  const out = items.flatMap((i) => {
    const parsed = parseItemId(i);
    if (parsed?.kind === "bundle") return (p.bundles[parsed.name] ?? []).map((s) => (parseItemId(s) ? s : `skill:${s}`));
    if (parsed?.kind === "source") return [i, ...(p.sources[parsed.name]?.skills ?? []).map((s) => `skill:${s}`)];
    return [i];
  });
  return [...new Set(out)];
}

export const sourceMode = (p: Policy, alias: string, agent: string): SourceMode => p.sources[alias]?.modes[agent] ?? "flat";

export const sourcesOf = (p: Policy, skill: string): string[] =>
  Object.keys(p.sources).filter((a) => p.sources[a]!.skills?.includes(skill));

function targetMatches(t: Target | undefined, agent: string, repo: string | null): boolean {
  if (!t) return false;
  if (t.agents && !t.agents.includes(agent)) return false;
  const repos = t.repos === undefined ? ["*"] : typeof t.repos === "string" ? [t.repos] : t.repos;
  return repos.some((pat) => repoMatches(pat, repo));
}

const ruleMatches = (p: Policy, r: Rule, agent: string, repo: string | null) =>
  targetMatches(typeof r.to === "string" ? p.targets[r.to] : r.to, agent, repo);

const refOf = (r: Rule): RuleRef => ({ id: r.id ?? ruleId(r), verb: r.verb, items: r.items, to: r.to });
const refs = (rules: Rule[]): RuleRef[] => rules.map(refOf).sort((a, b) => a.id.localeCompare(b.id));

export function explain(p: Policy, item: string, agent: string, repo: string | null): Explanation {
  const naming = (verb: Verb) => p.rules.filter((r) => r.verb === verb && expandItems(p, r.items).includes(item));
  const parsed = parseItemId(item);

  const grants = naming("give").filter((r) => ruleMatches(p, r, agent, repo));
  const onlys = naming("only");
  const failing = onlys.filter((r) => !ruleMatches(p, r, agent, repo));
  const denies = naming("deny").filter((r) => ruleMatches(p, r, agent, repo));

  const out: Explanation = { visible: false, decidedBy: [], blockedGrants: [] };
  if (parsed?.kind === "mcp" && !(parsed.name in p.mcp)) out.undefinedMcp = true;

  if (parsed?.kind === "skill" && p.skills[parsed.name]?.lifecycle === "retired") {
    out.retired = true;
    return out;
  }

  if (grants.length > 0 && failing.length === 0 && denies.length === 0) {
    out.visible = true;
    out.decidedBy = refs([...grants, ...onlys]);
  } else {
    out.decidedBy = refs([...failing, ...denies]);
    if (out.decidedBy.length > 0) out.blockedGrants = refs(grants);
    else if (parsed?.kind === "plugin") out.observed = true;
  }
  return out;
}

export const visible = (p: Policy, item: string, agent: string, repo: string | null): boolean =>
  explain(p, item, agent, repo).visible;

function candidates(p: Policy): string[] {
  const all = new Set<string>([
    ...Object.keys(p.skills).map((s) => `skill:${s}`),
    ...Object.keys(p.mcp).map((m) => `mcp:${m}`),
    ...p.rules.flatMap((r) => expandItems(p, r.items)),
  ]);
  return [...all].filter((i) => parseItemId(i)?.kind !== "bundle").sort();
}

export function effective(p: Policy, agent: string, repo: string | null): Effective {
  const out: Effective = { skills: [], mcp: [], usePlugin: [], undefinedMcp: [], sources: [], plugins: { on: [], off: [] } };
  const nativeSkill = (name: string) => sourcesOf(p, name).some((a) => sourceMode(p, a, agent) === "native");
  for (const item of candidates(p)) {
    const parsed = parseItemId(item)!;
    if (parsed.kind === "source") {
      if (explain(p, item, agent, repo).visible) out.sources.push(parsed.name);
    } else if (parsed.kind === "plugin") {
      const e = explain(p, item, agent, repo);
      if (!e.observed) (e.visible ? out.plugins.on : out.plugins.off).push(parsed.name);
    } else if (parsed.kind === "skill" || parsed.kind === "mcp") {
      const e = explain(p, item, agent, repo);
      if (!e.visible) continue;
      if (parsed.kind === "skill" && nativeSkill(parsed.name)) continue;
      (parsed.kind === "skill" ? out.skills : out.mcp).push(parsed.name);
      if (e.undefinedMcp) out.undefinedMcp.push(parsed.name);
    }
  }
  const plugin = p.rules.filter((r) => r.verb === "use_plugin" && ruleMatches(p, r, agent, repo));
  out.usePlugin = [...new Set(plugin.flatMap((r) => expandItems(p, r.items)))].sort();
  return out;
}

function literalRepos(p: Policy): string[] {
  const named = Object.values(p.targets).flatMap((t) => (t.repos === undefined ? [] : [t.repos].flat()));
  const inline = p.rules.flatMap((r) => (typeof r.to === "string" || r.to.repos === undefined ? [] : [r.to.repos].flat()));
  const literal = [...named, ...inline].filter((r) => !r.includes("*")).map(normalizeRemote);
  return [...new Set(literal)].sort();
}

export function matrix(p: Policy, axis: { repo: string | null } | { agent: string }): Matrix {
  const items = candidates(p);
  const cell = (item: string, agent: string, repo: string | null): Cell => {
    const e = explain(p, item, agent, repo);
    return { on: e.visible, decidedBy: e.decidedBy };
  };
  if ("repo" in axis) {
    const columns = [...MATRIX_BUILTIN_AGENTS, ...Object.keys(p.agents).filter((a) => !(MATRIX_BUILTIN_AGENTS as readonly string[]).includes(a) && a !== "generic")];
    return { columns, rows: items.map((item) => ({ item, cells: columns.map((a) => cell(item, a, axis.repo)) })) };
  }
  const repos = literalRepos(p);
  const columns = [...repos, "user"];
  return {
    columns,
    rows: items.map((item) => ({ item, cells: columns.map((c) => cell(item, axis.agent, c === "user" ? null : c)) })),
  };
}
