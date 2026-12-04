import { createHash } from "node:crypto";
import type { Effect } from "../output.js";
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

// The sources a change installs from: those it names, and those that deliver a skill it names.
function sourcesTouched(after: Policy, items: string[]) {
  const aliases = new Set<string>();
  for (const item of items) {
    const parsed = parseItemId(item);
    if (parsed?.kind === "source") aliases.add(parsed.name);
    if (parsed?.kind === "skill") for (const a of sourcesOf(after, parsed.name)) aliases.add(a);
  }
  return [...aliases].sort().map((alias) => {
    const d = after.sources[alias];
    return d ? [alias, d.repo, d.ref, d.follow, d.pin, d.skillsPath, d.pick ?? null] : [alias, null];
  });
}

// Only what a confirmation binds, so the same state digests the same in a dry run and in the run that writes.
export function planDigest(argv: string[], effect: Effect[], after: Policy, items: string[]): string {
  const rows = effect.map((e) => [e.item, e.agent, e.scope, e.layer, e.before, e.after]);
  const value = [argv.filter((a) => !RUN_FLAGS.has(a)), rows, sourcesTouched(after, items)];
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
