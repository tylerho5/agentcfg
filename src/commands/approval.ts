import { createHash } from "node:crypto";
import type { Effect } from "../output.js";
import { literalScopes } from "../policy/reach.js";
import { sourcesOf } from "../policy/resolve.js";
import { parseItemId, type Policy } from "../policy/types.js";

// A caller that confirms plans itself, as the dashboard does. The CLI never sets one.
export interface Approval {
  // the digest of the plan the user confirmed; a write whose plan digests differently is not made
  expect?: string;
  // receives the digest of the plan a run computed, before it writes or returns the plan
  seen?: (digest: string) => void;
}

const RUN_FLAGS = new Set(["--json", "--dry-run", "--yes"]);

// Object keys sorted at every depth, so the same parsed policy serializes the same however it was built.
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => [k, stable(o[k])]));
  }
  return v;
}

// The items a change delivers: those it names, and the sources that deliver a skill it names.
function itemsTouched(after: Policy, items: string[]): string[] {
  const out = new Set(items);
  for (const item of items) {
    const parsed = parseItemId(item);
    if (parsed?.kind === "skill") for (const a of sourcesOf(after, parsed.name)) out.add(`source:${a}`);
  }
  return [...out].sort();
}

// Everything in the policy that decides how one item is delivered: its definition, reach and repo copies.
function definition(after: Policy, item: string) {
  const parsed = parseItemId(item);
  const def = parsed?.kind === "skill" ? after.skills[parsed.name]
    : parsed?.kind === "mcp" ? after.mcp[parsed.name]
    : parsed?.kind === "source" ? after.sources[parsed.name]
    : undefined;
  const exports = parsed?.kind === "skill"
    ? Object.entries(after.exports).filter(([, skills]) => parsed.name in skills).map(([repo, skills]) => [repo, skills[parsed.name]]).sort()
    : [];
  return {
    item, def: def ?? null, reach: after.reach[item] ?? null, repoCopy: after.repoCopy?.[item] ?? null,
    repoOnly: !!after.repoOnly?.includes(item), exports,
  };
}

// Every [agents.<name>] table: which agents a write reaches, and where, depends on agent settings in ways the plan rows do not show.
const agentTables = (after: Policy) => Object.keys(after.agents).sort().map((a) => [a, after.agents[a]]);

// Only what a confirmation binds, so the same state digests the same in a dry run and in the run that writes.
// Edits to items the change does not touch stay out, so another device's unrelated push does not void a plan; agent tables are the exception.
export function planDigest(argv: string[], effect: Effect[], after: Policy, items: string[]): string {
  const rows = effect.map((e) => [e.item, e.agent, e.scope, e.layer, e.before, e.after]);
  const defs = itemsTouched(after, items).map((i) => definition(after, i));
  const tokens = new Set(defs.flatMap((d) => [d.reach, d.repoCopy].flatMap((r) => (r ? literalScopes(r) : []))));
  const groups = [...tokens].filter((t) => after.groups[t]).sort().map((g) => [g, after.groups[g]]);
  const agents = agentTables(after);
  const value = stable([argv.filter((a) => !RUN_FLAGS.has(a)), rows, defs, groups, agents]);
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
