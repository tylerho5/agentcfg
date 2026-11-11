import { existsSync } from "node:fs";
import { listLibrary } from "../device.js";
import { parsePolicy } from "../policy/parse.js";
import type { Policy, PolicyError } from "../policy/types.js";
import { pinTree, scanSkills } from "./cache.js";

export interface SourceSkills {
  alias: string;
  tree: string | null;
  skills: Map<string, string>;
  missingPicks: string[];
  duplicates: string[];
  unsafe: string[];
}

export function sourceCatalog(policy: Policy): Record<string, SourceSkills> {
  const out: Record<string, SourceSkills> = {};
  for (const [alias, def] of Object.entries(policy.sources)) {
    const tree = pinTree(alias, def.pin);
    if (!existsSync(tree)) {
      out[alias] = { alias, tree: null, skills: new Map(), missingPicks: [], duplicates: [], unsafe: [] };
      continue;
    }
    out[alias] = { alias, tree, ...scanSkills(tree, def.skillsPath, def.pick) };
  }
  return out;
}

export function sourceSkillNames(text: string): Record<string, string[] | null> {
  const { policy } = parsePolicy(text, []);
  return Object.fromEntries(
    Object.entries(sourceCatalog(policy)).map(([alias, s]) => [alias, s.tree === null ? null : [...s.skills.keys()]]),
  );
}

export function parsePolicyAt(repo: string, text: string, extra: string[] = []): { policy: Policy; errors: PolicyError[] } {
  return parsePolicy(text, [...listLibrary(repo).keys(), ...extra], sourceSkillNames(text));
}
