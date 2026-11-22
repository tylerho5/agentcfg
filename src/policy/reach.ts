import { normalizeRemote, repoMatches } from "../identity.js";
import { REACH_KEYS, USER_SCOPE, type Axis, type Reach, type Rect } from "./types.js";

export const ALL: Axis = { kind: "all", written: "omitted" };
const NONE: Axis = { kind: "list", items: [] };

export const everywhere = (): Reach => ({ on: false, rects: [{ agents: ALL, repos: ALL }] });
export const nowhere = (): Reach => ({ on: false, rects: [{ agents: NONE, repos: ALL }] });

// What a command asks for: null on an axis means every member.
export interface Target {
  agents: string[] | null;
  repos: string[] | null;
}

type Groups = Record<string, string[]>;

const isGlob = (t: string) => t.includes("*");
const norm = (t: string) => (t === USER_SCOPE ? t : normalizeRemote(t).toLowerCase());

// Whether written scope token w names every scope that token t names.
function scopeCovers(groups: Groups, w: string, t: string): boolean {
  if (groups[t]) return groups[t]!.every((x) => scopeCovers(groups, w, x));
  if (groups[w]) return groups[w]!.some((x) => scopeCovers(groups, x, t));
  if (w === USER_SCOPE || t === USER_SCOPE) return w === t;
  if (isGlob(t)) return w === t || (isGlob(w) && repoMatches(w, t.replace(/\*/g, "")));
  return isGlob(w) ? repoMatches(w, norm(t)) : norm(w) === norm(t);
}

const agentCovers = (w: string, t: string) => w === t;

type Covers = (w: string, t: string) => boolean;

const coversFor = (groups: Groups, key: "agents" | "repos"): Covers =>
  key === "agents" ? agentCovers : (w, t) => scopeCovers(groups, w, t);

const overlaps = (c: Covers, w: string, t: string) => c(w, t) || c(t, w);

function holds(a: Axis, c: Covers, t: string): boolean {
  if (a.kind === "all") return true;
  if (a.kind === "list") return a.items.some((w) => c(w, t));
  return (a.in === null || a.in.some((w) => c(w, t))) && !a.except.some((x) => overlaps(c, x, t));
}

const isEmpty = (a: Axis) => (a.kind === "list" && a.items.length === 0) || (a.kind === "except" && a.in !== null && a.in.length === 0);
const isEvery = (a: Axis) => a.kind === "all" || (a.kind === "except" && a.in === null && a.except.length === 0);

// a is a subset of b, judged token by token.
function within(a: Axis, b: Axis, c: Covers): boolean {
  if (isEmpty(a) || isEvery(b)) return true;
  if (a.kind === "all") return false;
  if (a.kind === "list") return a.items.every((w) => holds(b, c, w));
  if (a.in !== null) return a.in.every((w) => holds(b, c, w));
  return b.kind === "except" && b.in === null && b.except.every((x) => a.except.some((y) => c(y, x)));
}

const same = (a: Axis, b: Axis, c: Covers) => within(a, b, c) && within(b, a, c);

function meets(a: Axis, b: Axis, c: Covers): boolean {
  if (isEmpty(a) || isEmpty(b)) return false;
  if (b.kind !== "list") return true;
  return b.items.some((t) => a.kind === "all" || (a.kind === "list" ? a.items.some((w) => overlaps(c, w, t)) : (a.in === null || a.in.some((w) => overlaps(c, w, t))) && !a.except.some((x) => c(x, t))));
}

const targetAxis = (xs: string[] | null): Axis => (xs === null ? ALL : { kind: "list", items: [...new Set(xs)] });
const targetRect = (t: Target): Rect => ({ agents: targetAxis(t.agents), repos: targetAxis(t.repos) });

const add = (xs: string[], more: string[], c: Covers) => [...xs, ...more.filter((t, i) => !xs.some((w) => c(w, t)) && more.indexOf(t) === i)];

// a widened by b, kept in a's form; null when a's form cannot hold the result.
function union(a: Axis, b: Axis, c: Covers): Axis | null {
  if (b.kind === "all") return a.kind === "all" ? a : ALL;
  if (a.kind === "all" || b.kind !== "list") return a.kind === "all" ? a : null;
  if (a.kind === "list") return { kind: "list", items: add(a.items, b.items, c) };
  if (a.except.some((x) => b.items.some((t) => c(x, t) && !c(t, x)))) return null;
  const except = a.except.filter((x) => !b.items.some((t) => c(t, x)));
  if (a.in === null && !except.length) return ALL;
  return { kind: "except", in: a.in === null ? null : add(a.in, b.items, c), except };
}

// a narrowed by removing b, kept in a's form where it can be.
function minus(a: Axis, b: Axis, c: Covers): Axis {
  if (b.kind !== "list") return NONE;
  if (a.kind === "all") return { kind: "except", in: null, except: [...b.items] };
  if (a.kind === "list") {
    const kept = a.items.filter((w) => !b.items.some((t) => c(t, w)));
    const inside = b.items.filter((t) => kept.some((w) => c(w, t) && !c(t, w)));
    return inside.length ? { kind: "except", in: kept, except: inside } : { kind: "list", items: kept };
  }
  const keepIn = a.in === null ? null : a.in.filter((w) => !b.items.some((t) => c(t, w)));
  return { kind: "except", in: keepIn, except: add(a.except, b.items.filter((t) => holds(a, c, t)), c) };
}

function meet(a: Axis, b: Axis, c: Covers): Axis {
  if (b.kind !== "list") return a;
  if (a.kind === "all") return b;
  const mine = a.kind === "list" ? a.items.filter((w) => b.items.some((t) => c(t, w))) : [];
  return { kind: "list", items: add(mine, b.items.filter((t) => holds(a, c, t)), c) };
}

interface Ops {
  agents: Covers;
  repos: Covers;
}

const opsFor = (groups: Groups): Ops => ({ agents: coversFor(groups, "agents"), repos: coversFor(groups, "repos") });
const rectEmpty = (r: Rect) => isEmpty(r.agents) || isEmpty(r.repos);
const rectWithin = (r: Rect, s: Rect, o: Ops) => rectEmpty(r) || (within(r.agents, s.agents, o.agents) && within(r.repos, s.repos, o.repos));
const rectMeets = (r: Rect, s: Rect, o: Ops) => meets(r.agents, s.agents, o.agents) && meets(r.repos, s.repos, o.repos);

const shaped = (was: Reach, rects: Rect[]): Reach => {
  if (!rects.length) return was.on ? { on: true, rects: [] } : nowhere();
  return { on: was.on || rects.length > 1, rects };
};

export function give(reach: Reach | undefined, t: Target, groups: Groups = {}): Reach {
  const T = targetRect(t);
  if (!reach) return { on: false, rects: [T] };
  const o = opsFor(groups);
  if (reach.rects.some((r) => rectWithin(T, r, o))) return reach;
  const rects = [...reach.rects];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    // An empty rectangle holds nothing to keep, and widening its other axis would reach past the target.
    if (rectEmpty(r)) {
      rects[i] = T;
      return { on: reach.on, rects };
    }
    let next: Rect | null = null;
    if (rectWithin(r, T, o)) {
      const agents = union(r.agents, T.agents, o.agents);
      const repos = union(r.repos, T.repos, o.repos);
      if (agents && repos) next = { agents, repos };
    }
    if (!next && same(r.repos, T.repos, o.repos)) {
      const agents = union(r.agents, T.agents, o.agents);
      if (agents) next = { agents, repos: r.repos };
    }
    if (!next && same(r.agents, T.agents, o.agents)) {
      const repos = union(r.repos, T.repos, o.repos);
      if (repos) next = { agents: r.agents, repos };
    }
    if (next) {
      rects[i] = next;
      return { on: reach.on, rects };
    }
  }
  return shaped(reach, [...rects.filter((r) => !rectEmpty(r)), T]);
}

export function deny(reach: Reach | undefined, t: Target, groups: Groups = {}): Reach {
  if (!reach) return nowhere();
  const T = targetRect(t);
  const o = opsFor(groups);
  const out: Rect[] = [];
  let changed = false;
  for (const r of reach.rects) {
    if (rectEmpty(r) || !rectMeets(r, T, o)) {
      out.push(r);
      continue;
    }
    changed = true;
    const allAgents = within(r.agents, T.agents, o.agents);
    const allRepos = within(r.repos, T.repos, o.repos);
    if (allAgents && allRepos) continue;
    if (allAgents) out.push({ agents: r.agents, repos: minus(r.repos, T.repos, o.repos) });
    else if (allRepos) out.push({ agents: minus(r.agents, T.agents, o.agents), repos: r.repos });
    else {
      out.push({ agents: minus(r.agents, T.agents, o.agents), repos: r.repos });
      out.push({ agents: meet(r.agents, T.agents, o.agents), repos: minus(r.repos, T.repos, o.repos) });
    }
  }
  if (!changed) return reach;
  const kept = out.filter((r) => !rectEmpty(r));
  return kept.length === 1 && !reach.on ? { on: false, rects: kept } : shaped(reach, kept);
}

export function only(reach: Reach | undefined, t: Target, groups: Groups = {}): Reach {
  const T = targetRect(t);
  if (!reach) return { on: false, rects: [T] };
  const o = opsFor(groups);
  if (reach.rects.every((r) => rectWithin(r, T, o))) return reach;
  const out = reach.rects.map((r) => ({ agents: meet(r.agents, T.agents, o.agents), repos: meet(r.repos, T.repos, o.repos) }));
  return shaped(reach, out.filter((r) => !rectEmpty(r)));
}

// Membership: some rectangle holds both the agent and the scope (repo identity, or null for user scope).
export function scopeHolds(groups: Groups, token: string, repo: string | null): boolean {
  if (token === USER_SCOPE) return repo === null;
  if (groups[token]) return groups[token]!.some((x) => scopeHolds({}, x, repo));
  return repo !== null && repoMatches(token, repo);
}

function axisHolds(a: Axis, match: (token: string) => boolean): boolean {
  if (a.kind === "all") return true;
  if (a.kind === "list") return a.items.some(match);
  return (a.in === null || a.in.some(match)) && !a.except.some(match);
}

export function reaches(groups: Groups, reach: Reach, agent: string, repo: string | null): boolean {
  return reach.rects.some((r) => axisHolds(r.agents, (t) => t === agent) && axisHolds(r.repos, (t) => scopeHolds(groups, t, repo)));
}

// An agent the reach names by id, as opposed to one an "all" or except form takes in.
export const names = (reach: Reach, agent: string): boolean =>
  reach.rects.some((r) => (r.agents.kind === "list" ? r.agents.items : r.agents.kind === "except" ? r.agents.in ?? [] : []).includes(agent));

// Every scope for this agent, so a source with this reach is on wherever the agent runs.
export const everyScope = (reach: Reach, agent: string): boolean =>
  reach.rects.some((r) => axisHolds(r.agents, (t) => t === agent) && isEvery(r.repos));

export const reachesAgent = (reach: Reach, agent: string): boolean =>
  reach.rects.some((r) => !isEmpty(r.repos) && axisHolds(r.agents, (t) => t === agent));

// The literal repo identities an entry writes, for naming the repos a policy knows.
export const literalScopes = (reach: Reach): string[] =>
  reach.rects.flatMap((r) => (r.repos.kind === "list" ? r.repos.items : r.repos.kind === "except" ? [...(r.repos.in ?? []), ...r.repos.except] : []));

const listText = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const scopeName = (t: string) => (t === USER_SCOPE ? "user scope" : t);

function agentsText(a: Axis): string {
  if (a.kind === "all") return "every agent";
  if (a.kind === "list") return a.items.length ? listText(a.items) : "no agent";
  const base = a.in === null ? "every agent" : listText(a.in);
  return a.except.length ? `${base} except ${listText(a.except)}` : base;
}

function reposText(a: Axis): string {
  if (a.kind === "all") return "everywhere";
  if (a.kind === "list") return a.items.length ? `in ${listText(a.items.map(scopeName))}` : "nowhere";
  const base = a.in === null ? "everywhere" : `in ${listText(a.in.map(scopeName))}`;
  return a.except.length ? `${base} except ${listText(a.except.map(scopeName))}` : base;
}

const rectText = (r: Rect) => (isEmpty(r.agents) ? "no agent" : isEmpty(r.repos) ? "no scope" : `${agentsText(r.agents)} ${reposText(r.repos)}`);

export function describeReach(reach: Reach): string {
  const parts = reach.rects.filter((r) => !rectEmpty(r)).map(rectText);
  return parts.length ? parts.join(", and ") : "no agent";
}

type Value = string | string[] | { [k: string]: Value | undefined } | Value[];

function axisValue(a: Axis): Value | undefined {
  if (a.kind === "all") return a.written === "all" ? "all" : undefined;
  if (a.kind === "list") return a.items;
  if (a.in === null) return { except: a.except };
  return a.except.length ? { in: a.in, except: a.except } : { in: a.in };
}

const rectValue = (r: Rect): Record<string, Value | undefined> => ({ agents: axisValue(r.agents), repos: axisValue(r.repos) });

// The entry keys that write this reach; a key mapped to undefined is left out.
export function reachFields(reach: Reach): Record<(typeof REACH_KEYS)[number], Value | undefined> {
  if (reach.on) return { agents: undefined, repos: undefined, on: reach.rects.map(rectValue) as Value[] };
  const r = rectValue(reach.rects[0] ?? { agents: NONE, repos: ALL });
  return { agents: r.agents, repos: r.repos, on: undefined };
}

// fmt: drop empty rectangles from on and duplicate list members.
export function tidyReach(reach: Reach): Reach {
  const dedupe = (xs: string[]) => [...new Set(xs)];
  const axis = (a: Axis): Axis =>
    a.kind === "list" ? { kind: "list", items: dedupe(a.items) } : a.kind === "except" ? { kind: "except", in: a.in && dedupe(a.in), except: dedupe(a.except) } : a;
  const rects = reach.rects.map((r) => ({ agents: axis(r.agents), repos: axis(r.repos) }));
  return reach.on ? { on: true, rects: rects.filter((r) => !rectEmpty(r)) } : { on: false, rects };
}

export const sameReach = (a: Reach | undefined, b: Reach | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
