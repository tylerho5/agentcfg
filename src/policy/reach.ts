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

// Whether written scope tokens w and t name some scope in common. Two globs share scopes only when one covers the other.
function scopeMeets(groups: Groups, w: string, t: string): boolean {
  if (groups[w]) return groups[w]!.some((x) => scopeMeets(groups, x, t));
  if (groups[t]) return groups[t]!.some((x) => scopeMeets(groups, w, x));
  return scopeCovers(groups, w, t) || scopeCovers(groups, t, w);
}

// How the tokens of one axis relate: covers(w, t) when t is inside w, meets(w, t) when they share a member.
interface Rel {
  covers: (w: string, t: string) => boolean;
  meets: (w: string, t: string) => boolean;
  members: (t: string) => string[] | undefined;
}

const agentRel: Rel = { covers: (w, t) => w === t, meets: (w, t) => w === t, members: () => undefined };

const scopeRel = (groups: Groups): Rel => ({
  covers: (w, t) => scopeCovers(groups, w, t),
  meets: (w, t) => scopeMeets(groups, w, t),
  members: (t) => groups[t],
});

// Token t is inside axis a.
function holds(a: Axis, r: Rel, t: string): boolean {
  if (a.kind === "all") return true;
  if (a.kind === "list") return a.items.some((w) => r.covers(w, t));
  return (a.in === null || a.in.some((w) => r.covers(w, t))) && !a.except.some((x) => r.meets(x, t));
}

const isEmpty = (a: Axis) => (a.kind === "list" && a.items.length === 0) || (a.kind === "except" && a.in !== null && a.in.length === 0);
const isEvery = (a: Axis) => a.kind === "all" || (a.kind === "except" && a.in === null && a.except.length === 0);

// Token t shares some member with axis a.
function touches(a: Axis, r: Rel, t: string): boolean {
  if (isEmpty(a)) return false;
  if (a.kind === "all") return true;
  if (a.kind === "list") return a.items.some((w) => r.meets(w, t));
  return (a.in === null || a.in.some((w) => r.meets(w, t))) && !a.except.some((x) => r.covers(x, t));
}

// a is a subset of b, judged token by token.
function within(a: Axis, b: Axis, r: Rel): boolean {
  if (isEmpty(a) || isEvery(b)) return true;
  if (a.kind === "all") return false;
  if (a.kind === "list") return a.items.every((w) => holds(b, r, w));
  if (a.in !== null) return a.in.every((w) => holds(b, r, w));
  return b.kind === "except" && b.in === null && b.except.every((x) => a.except.some((y) => r.covers(y, x)));
}

const same = (a: Axis, b: Axis, r: Rel) => within(a, b, r) && within(b, a, r);

function meets(a: Axis, b: Axis, r: Rel): boolean {
  if (isEmpty(a) || isEmpty(b)) return false;
  if (b.kind !== "list") return true;
  return b.items.some((t) => touches(a, r, t));
}

const targetAxis = (xs: string[] | null): Axis => (xs === null ? ALL : { kind: "list", items: [...new Set(xs)] });
const targetRect = (t: Target): Rect => ({ agents: targetAxis(t.agents), repos: targetAxis(t.repos) });

const add = (xs: string[], more: string[], r: Rel) =>
  more.reduce((acc, t) => (acc.some((w) => r.covers(w, t)) ? acc : [...acc, t]), xs);

// a widened by b, kept in a's form; null when a's form cannot hold the result.
function union(a: Axis, b: Axis, r: Rel): Axis | null {
  if (b.kind === "all") return a.kind === "all" ? a : ALL;
  if (a.kind === "all" || b.kind !== "list") return a.kind === "all" ? a : null;
  if (a.kind === "list") return { kind: "list", items: add(a.items, b.items, r) };
  const except: string[] = [];
  for (const x of a.except) {
    if (b.items.some((t) => r.covers(t, x))) continue;
    // b reaches into part of x, which one except list cannot say
    if (b.items.some((t) => r.meets(x, t))) return null;
    except.push(x);
  }
  if (a.in === null && !except.length) return ALL;
  return { kind: "except", in: a.in === null ? null : add(a.in, b.items, r), except };
}

// a narrowed by removing b, kept in a's form where it can be.
function minus(a: Axis, b: Axis, r: Rel): Axis {
  if (b.kind !== "list") return NONE;
  if (a.kind === "all") return { kind: "except", in: null, except: add([], b.items, r) };
  if (a.kind === "list") {
    const kept = a.items.filter((w) => !b.items.some((t) => r.covers(t, w)));
    const cut = add([], b.items.filter((t) => kept.some((w) => r.meets(w, t))), r);
    return cut.length ? { kind: "except", in: kept, except: cut } : { kind: "list", items: kept };
  }
  const rest: Axis = { kind: "except", in: a.in === null ? null : a.in.filter((w) => !b.items.some((t) => r.covers(t, w))), except: a.except };
  const cut = b.items.filter((t) => touches(rest, r, t));
  return { kind: "except", in: rest.in, except: add(a.except.filter((x) => !cut.some((t) => r.covers(t, x))), cut, r) };
}

// The tokens that name exactly what w and t share, splitting a group into its members.
function common(w: string, t: string, r: Rel): string[] {
  if (r.covers(t, w)) return [w];
  if (r.covers(w, t)) return [t];
  const g = r.members(w) ?? [];
  if (g.length) return g.flatMap((x) => common(x, t, r));
  return (r.members(t) ?? []).flatMap((x) => common(w, x, r));
}

function meet(a: Axis, b: Axis, r: Rel): Axis {
  if (b.kind !== "list") return a;
  if (a.kind === "all") return b;
  const both = (ws: string[]) => add([], ws.flatMap((w) => b.items.flatMap((t) => common(w, t, r))), r);
  if (a.kind === "list") return { kind: "list", items: both(a.items) };
  const inside = (a.in === null ? add([], b.items, r) : both(a.in)).filter((t) => !a.except.some((x) => r.covers(x, t)));
  const except = a.except.filter((x) => inside.some((t) => r.meets(t, x)));
  return a.in === null && !except.length ? { kind: "list", items: inside } : { kind: "except", in: inside, except };
}

interface Ops {
  agents: Rel;
  repos: Rel;
}

const opsFor = (groups: Groups): Ops => ({ agents: agentRel, repos: scopeRel(groups) });
const rectEmpty = (r: Rect) => isEmpty(r.agents) || isEmpty(r.repos);
const rectWithin = (r: Rect, s: Rect, o: Ops) => rectEmpty(r) || (within(r.agents, s.agents, o.agents) && within(r.repos, s.repos, o.repos));
const rectMeets = (r: Rect, s: Rect, o: Ops) => meets(r.agents, s.agents, o.agents) && meets(r.repos, s.repos, o.repos);

const shaped = (was: Reach, rects: Rect[]): Reach => {
  if (!rects.length) return was.on ? { on: true, rects: [] } : nowhere();
  return { on: was.on || rects.length > 1, rects };
};

// Every cell of the target is in one rectangle of the reach.
export const holdsTarget = (reach: Reach | undefined, t: Target, groups: Groups = {}): boolean =>
  !!reach && reach.rects.some((r) => rectWithin(targetRect(t), r, opsFor(groups)));

// Every cell of the reach is in the target.
export const withinTarget = (reach: Reach | undefined, t: Target, groups: Groups = {}): boolean =>
  !!reach && reach.rects.every((r) => rectWithin(r, targetRect(t), opsFor(groups)));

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
