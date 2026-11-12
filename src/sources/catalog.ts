import { existsSync } from "node:fs";
import { join } from "node:path";
import { listLibrary } from "../device.js";
import { externalUnion, readInventories } from "../inventory.js";
import { runGit } from "../git.js";
import { NAME } from "../name.js";
import type { NeedsYou, Unchanged } from "../output.js";
import { parsePolicy } from "../policy/parse.js";
import type { Policy, PolicyError } from "../policy/types.js";
import { redactUrl } from "../redact.js";
import { ensurePinTree, fetchSource, pinTree, scanSkills, sourceRoot } from "./cache.js";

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
  return parsePolicy(text, [...listLibrary(repo).keys(), ...extra], sourceSkillNames(text), externalUnion(readInventories(repo)));
}

// A pin counts as held while some branch of the bare clone still reaches it.
async function pinReachable(alias: string, pin: string): Promise<boolean> {
  try {
    const r = await runGit(join(sourceRoot(alias), "repo.git"), ["for-each-ref", "--count=1", "--contains", pin, "refs/heads"]);
    return r.status === 0 && r.stdout !== "";
  } catch {
    return false;
  }
}

export async function refreshSources(text: string): Promise<{ needsYou: NeedsYou[]; notes: Unchanged[] }> {
  const out = { needsYou: [] as NeedsYou[], notes: [] as Unchanged[] };
  const { policy } = parsePolicy(text, []);
  for (const [alias, def] of Object.entries(policy.sources)) {
    const item = `source:${alias}`;
    const url = redactUrl(def.repo);
    const fetched = await fetchSource(alias, def.repo);
    if (fetched.state === "offline") {
      const reason = `Could not reach ${url}; ${item} stays at its last fetched state`;
      out.notes.push({ items: [item], reason_code: "source_offline", reason, text: `${reason}.` });
      continue;
    }
    if (fetched.state === "auth") {
      out.needsYou.push({
        reason_code: "source_auth",
        action: `Could not fetch ${item} from ${url}: the remote refused this device's git credentials. Set up an SSH key or run gh auth setup-git, then sync again.`,
      });
    } else if (fetched.state === "failed") {
      out.needsYou.push({ reason_code: "source_fetch_failed", action: `Could not fetch ${item} from ${url} (${fetched.detail}); check the URL and access, then sync again.` });
    }
    const tree = await ensurePinTree(alias, def.pin);
    if (fetched.state === "ok" && (!tree || !(await pinReachable(alias, def.pin)))) {
      out.needsYou.push({
        reason_code: "source_pin_missing",
        action: `${item} is pinned to ${def.pin.slice(0, 7)}, which ${url} no longer has${tree ? "; the copy on this device keeps serving" : ""}. Run ${NAME} source update ${alias} --to <sha> to choose another commit.`,
      });
    }
  }
  return out;
}
