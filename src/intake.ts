import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentDef } from "./agents/registry.js";
import { discoverCheckouts, expandHome, listLibrary, type Device } from "./device.js";
import { POLICY_FILE } from "./name.js";
import type { Change, NeedsYou } from "./output.js";
import { addRule, upsertTarget } from "./policy/edit.js";
import { parsePolicy } from "./policy/parse.js";
import { createDirLink, trackedPaths, yamlGet, type LinkOptions } from "./render/links.js";
import { loadState, saveState, type State } from "./state.js";

export const SETTLE_MS = 10 * 60_000;

export type IntakeKind = "adopt" | "collision" | "personal_or_team" | "check_failed" | "unsafe_name";

export interface IntakeCandidate {
  kind: IntakeKind;
  name: string;
  path: string;
  agents: string[];
  author?: string;
  needsYou?: NeedsYou;
}

export interface IntakeOptions {
  state?: State;
}

export interface AdoptOptions {
  state?: State;
  link?: LinkOptions;
  rename?: (from: string, to: string) => Promise<void>;
}

export interface AdoptResult {
  changed: Change[];
  needsYou: NeedsYou[];
  text: string;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EVERYWHERE = "everywhere";

async function isSkillDir(dir: string): Promise<boolean> {
  try {
    return (await lstat(dir)).isDirectory() && (await lstat(join(dir, "SKILL.md"))).isFile();
  } catch {
    return false;
  }
}

async function realSkillDirs(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory() && (await isSkillDir(join(root, e.name)))) out.push(join(root, e.name));
  }
  return out;
}

async function newestMtime(dir: string): Promise<number> {
  let newest = (await lstat(dir)).mtimeMs;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? await newestMtime(p) : (await lstat(p)).mtimeMs);
  }
  return newest;
}

function frontmatterAuthor(dir: string): string | undefined {
  let text = "";
  try {
    text = readFileSync(join(dir, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (fm === undefined) return undefined;
  return yamlGet(fm, "author") || yamlGet(fm, "metadata.author") || undefined;
}

export const authorSlug = (author: string) =>
  author.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[-.]+$/g, "");

export async function scanIntake(
  device: Device, registry: Record<string, AgentDef>, now: Date, opts: IntakeOptions = {},
): Promise<IntakeCandidate[]> {
  const state = opts.state ?? loadState();
  const library = listLibrary(device.repo);
  const out: IntakeCandidate[] = [];
  const agents = Object.values(registry);
  const seen = new Set<string>();

  const users = new Map<string, string[]>();
  for (const a of agents) {
    for (const r of a.skillRoots.user) {
      const root = expandHome(r.path);
      users.set(root, [...(users.get(root) ?? []), a.id]);
    }
  }
  for (const [root, ids] of users) {
    for (const path of await realSkillDirs(root)) {
      const key = realpathSync(path);
      if (seen.has(key) || state.links[path] !== undefined) continue;
      seen.add(key);
      const name = basename(path);
      const base = { name, path, agents: ids };
      if (!SAFE_NAME.test(name)) {
        out.push({ ...base, kind: "unsafe_name", needsYou: { reason_code: "unsafe_skill_name", action: `Rename ${path}; "${name}" cannot be used as a library folder name.` } });
        continue;
      }
      if (now.getTime() - (await newestMtime(path)) < SETTLE_MS) continue;
      if (library.has(name) || out.some((c) => c.kind === "adopt" && c.name === name)) {
        out.push({
          ...base, kind: "collision",
          needsYou: { reason_code: "intake_collision", action: `${path} has the same name as a skill already in the library; rename or remove one.` },
        });
        continue;
      }
      out.push({ ...base, kind: "adopt", author: frontmatterAuthor(path) });
    }
  }

  for (const co of await discoverCheckouts(device)) {
    const scope = `repo:${co.identity ?? co.path}`;
    for (const wt of co.worktrees) {
      const found = new Map<string, string[]>();
      for (const a of agents) {
        for (const r of a.skillRoots.project) {
          for (const path of await realSkillDirs(join(wt, r.path))) found.set(path, [...(found.get(path) ?? []), a.id]);
        }
      }
      if (found.size === 0) continue;
      const tracked = await trackedPaths(wt, [...found.keys()]);
      if (!tracked) {
        out.push({
          kind: "check_failed", name: basename(wt), path: wt, agents: [],
          needsYou: { reason_code: "tracked_check_failed", scope, action: `git ls-files failed in ${wt}; fix the checkout, then sync again.` },
        });
        continue;
      }
      for (const [path, ids] of found) {
        const key = realpathSync(path);
        if (tracked.has(path) || seen.has(key) || state.links[path] !== undefined) continue;
        seen.add(key);
        out.push({
          kind: "personal_or_team", name: basename(path), path, agents: [...new Set(ids)],
          needsYou: { reason_code: "personal_or_team", scope, action: `${path} is a new skill in a repo. Is it personal (move it to your library) or team (commit it)?` },
        });
      }
    }
  }
  return out;
}

async function copyVerified(from: string, to: string) {
  await cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
  const list = async (dir: string, prefix = ""): Promise<string[]> => {
    const rows: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) rows.push(...(await list(p, `${prefix}${e.name}/`)));
      else rows.push(`${prefix}${e.name}:${(await lstat(p)).size}`);
    }
    return rows.sort();
  };
  const [a, b] = await Promise.all([list(from), list(to)]);
  if (a.join("\n") !== b.join("\n")) {
    await rm(to, { recursive: true, force: true });
    throw new Error(`copy of ${from} did not verify`);
  }
}

async function moveDir(from: string, to: string, mv: (a: string, b: string) => Promise<void>) {
  await mkdir(dirname(to), { recursive: true });
  try {
    await mv(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await copyVerified(from, to);
    await rm(from, { recursive: true, force: true });
  }
}

const errText = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

export async function adopt(
  candidate: IntakeCandidate, repo: string, policyText: string, opts: AdoptOptions = {},
): Promise<AdoptResult> {
  const refuse = (n: NeedsYou): AdoptResult => ({ changed: [], needsYou: [n], text: policyText });
  if (candidate.kind !== "adopt") {
    return refuse(candidate.needsYou ?? { reason_code: "not_adoptable", action: `${candidate.path} cannot be adopted.` });
  }
  const { name, path } = candidate;
  if (!SAFE_NAME.test(name)) return refuse({ reason_code: "unsafe_skill_name", action: `Rename ${path}; "${name}" cannot be used as a library folder name.` });
  const slug = candidate.author ? authorSlug(candidate.author) : "";
  const dest = slug && SAFE_NAME.test(slug) ? join(repo, "installed", slug, name) : join(repo, name);
  const library = listLibrary(repo);
  if (library.has(name) || existsSync(dest)) {
    return refuse({ reason_code: "intake_collision", action: `${path} has the same name as a skill already in the library; rename or remove one.` });
  }

  const before = parsePolicy(policyText, [...library.keys(), name]);
  let text = policyText;
  if (before.errors.length === 0 && !before.policy.targets[EVERYWHERE]) text = upsertTarget(text, EVERYWHERE, { repos: "*" });
  try {
    text = addRule(text, { verb: "give", items: [`skill:${name}`], to: EVERYWHERE }).text;
  } catch (e) {
    return refuse({ reason_code: "policy_invalid", action: `Could not add a rule for skill:${name} (${(e as Error).message}); fix ${POLICY_FILE}, then sync again.` });
  }
  const after = parsePolicy(text, [...library.keys(), name]);
  if (before.errors.length > 0 || after.errors.length > 0) {
    const first = (before.errors[0] ?? after.errors[0])!;
    return refuse({ reason_code: "policy_invalid", action: `${POLICY_FILE} has errors (${first.message}); fix it, then sync again.` });
  }

  const mv = opts.rename ?? rename;
  try {
    await moveDir(path, dest, mv);
  } catch (e) {
    return refuse({ reason_code: "adopt_failed", action: `Could not move ${path} into the library (${errText(e)}); it was left where it is.` });
  }

  const state = opts.state ?? loadState();
  const policyFile = join(repo, POLICY_FILE);
  try {
    await writeFile(policyFile, text);
  } catch (e) {
    await moveDir(dest, path, mv).catch(() => undefined);
    return refuse({ reason_code: "adopt_failed", action: `Could not write ${policyFile} (${errText(e)}); ${path} was left where it is.` });
  }

  const changed: Change[] = [
    { operation: "adopt", item: `skill:${name}`, summary: `Moved ${path} into the library at ${dest}` },
    { operation: "give", item: `skill:${name}`, summary: `give skill:${name} to ${EVERYWHERE}` },
  ];
  const needsYou: NeedsYou[] = [];
  const link = await createDirLink(dest, path, opts.link);
  for (const p of link.leftovers) needsYou.push({ reason_code: "stray_link", action: `Remove ${p}; an agent may load it as an extra skill.` });
  if (link.kind === "failed") {
    needsYou.push({ reason_code: "link_back_failed", action: `${name} is now in the library at ${dest}, but ${path} could not be linked back; fix it, then sync again.` });
  } else {
    state.links[path] = dest;
    saveState(state);
  }
  return { changed, needsYou, text };
}
