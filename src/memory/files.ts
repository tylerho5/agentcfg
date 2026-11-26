import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { builtinAgents, type Env } from "../agents/registry.js";
import { loadDevice, type Checkout } from "../device.js";
import { blockLines, mergeExclude } from "../gitexclude.js";
import { NAME, CONFIG_DIR_NAME, DEVICE_FILE, POLICY_FILE } from "../name.js";
import { gitPath, trackedPaths } from "../worktrees.js";
import type { MemoryConfig } from "./config.js";
import { isExcluded, projectKey, samePath } from "./keys.js";
import { expandPath, parseInstructionSpec, type FileStoreSpec, type InstructionSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";

export const USER_INSTRUCTIONS: FileStoreSpec = { kind: "files", id: "user-instructions", scope: "user", enabled: true };
export const PROJECT_INSTRUCTIONS: FileStoreSpec = { kind: "files", id: "project-instructions", scope: "project", enabled: true };
export const FILE_STORES: readonly FileStoreSpec[] = [USER_INSTRUCTIONS, PROJECT_INSTRUCTIONS];

const EXCLUDE_MARKER = `${NAME}-memory`;

// A native rel as one clone path segment (".claude/CLAUDE.md" <-> ".claude%2FCLAUDE.md"), so a clone path splits at its last "/".
export const toCloneName = (rel: string): string => rel.replace(/%/g, "%25").replace(/\//g, "%2F");
export const toNativeRel = (name: string): string => name.replace(/%(2F|25)/gi, (m) => (m.toUpperCase() === "%2F" ? "/" : "%"));
export const nativeOf = (folder: string, name: string): string => join(folder, ...toNativeRel(name).split("/"));

type InstructionEntry = { key: string; user?: { dir: string; files: string[] }; project: string[] };

// Read [agents.<id>.instructions] from agentcfg.toml when present, then overlay memory.toml [instructions.<id>].
export function registeredInstructions(
  fromMemory: Record<string, InstructionSpec> = {},
  policyRepo?: string,
  env?: Env,
): Record<string, InstructionSpec> {
  const out: Record<string, InstructionSpec> = {};
  let repo = policyRepo;
  if (repo === undefined) {
    try {
      const home = env?.HOME ?? env?.USERPROFILE;
      repo = (home ? loadDevice(join(home, ".config", CONFIG_DIR_NAME, DEVICE_FILE)) : loadDevice()).repo;
    } catch {
      repo = undefined;
    }
  }
  if (repo) {
    try {
      const doc = parseToml(readFileSync(join(repo, POLICY_FILE), "utf8")) as Record<string, unknown>;
      const agents = doc.agents;
      if (typeof agents === "object" && agents !== null && !Array.isArray(agents)) {
        for (const [id, entry] of Object.entries(agents as Record<string, unknown>)) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const raw = (entry as Record<string, unknown>).instructions;
          if (raw === undefined) continue;
          try {
            out[id] = parseInstructionSpec(id, raw, false);
          } catch {
            // invalid policy entries are reported by policy sync; memory sync skips them cleanly
          }
        }
      }
    } catch {
      // missing or unreadable agentcfg.toml leaves built-ins plus memory.toml [instructions.*]
    }
  }
  for (const [id, spec] of Object.entries(fromMemory)) out[id] = spec;
  return out;
}

type Ranked = InstructionEntry & { rank: number; base?: { dir: string; files: string[] } };

// Built-in claims on a dir outrank registered ones; among registered entries the earlier one (policy, then memory.toml) wins.
function resolveInstructions(env: Env, extra: Record<string, InstructionSpec>): { entries: InstructionEntry[]; conflicts: { id: string; error: string }[] } {
  const map = new Map<string, Ranked>();
  for (const a of Object.values(builtinAgents(env))) {
    if (!a.instructions) continue;
    map.set(a.id, {
      key: a.id,
      ...(a.instructions.user ? { user: a.instructions.user } : {}),
      project: a.instructions.project,
      rank: 0,
    });
  }
  for (const [id, spec] of Object.entries(extra)) {
    if (!spec.enabled) {
      map.delete(id);
      continue;
    }
    const prior = map.get(id);
    const user = spec.user ?? prior?.user;
    const project = spec.project ?? prior?.project ?? [];
    map.set(id, {
      key: id, ...(user ? { user } : {}), project,
      rank: spec.user ? 1 : prior?.rank ?? 1,
      ...(spec.user && prior?.user ? { base: prior.user } : {}),
    });
  }

  // Two entries on one dir would share a folder id downstream and the later one would overwrite the earlier, so the loser's user placement is dropped.
  const dirOf = (u: { dir: string }) => normalize(expandPath(u.dir, {}, env));
  const owners: { dir: string; id: string; user: { dir: string; files: string[] } }[] = [];
  const conflicts: { id: string; error: string }[] = [];
  const claim = (e: Ranked, user: { dir: string; files: string[] }) => {
    const hit = owners.find((o) => samePath(o.dir, dirOf(user)));
    if (!hit) {
      owners.push({ dir: dirOf(user), id: e.key, user });
      return true;
    }
    if (user === e.user) {
      conflicts.push({
        id: `instructions.${e.key}`,
        error: `user.dir ${user.dir} is already used by ${hit.id}; add the file to [instructions.${hit.id}] instead (its user.files replaces the list, so keep ${hit.user.files.join(", ")} and add the new file)`,
      });
    }
    return false;
  };
  for (const e of [...map.values()].sort((a, b) => a.rank - b.rank)) {
    if (!e.user || claim(e, e.user)) continue;
    if (e.base && claim(e, e.base)) e.user = e.base;
    else delete e.user;
  }
  return { entries: [...map.values()].map(({ key, user, project }) => ({ key, ...(user ? { user } : {}), project })), conflicts };
}

function instructionEntries(env: Env, extra: Record<string, InstructionSpec> = {}): InstructionEntry[] {
  return resolveInstructions(env, extra).entries;
}

// Registered entries whose user.dir another entry already holds; reported as store errors by id `instructions.<id>`.
export const instructionConflicts = (env: Env, extra: Record<string, InstructionSpec> = {}): { id: string; error: string }[] =>
  resolveInstructions(env, extra).conflicts;

export function userDirs(env: Env, extra: Record<string, InstructionSpec> = {}): { key: string; dir: string; names: string[] }[] {
  return instructionEntries(env, extra).flatMap((a) =>
    a.user ? [{ key: a.key, dir: normalize(expandPath(a.user.dir, {}, env)), names: a.user.files.map(toCloneName) }] : [],
  );
}

// A project placement leaves out natives that belong to a user placement (~ or ~/.claude checked out as a repo).
export function allowlist(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, env: Env, extra: Record<string, InstructionSpec> = {},
): string[] {
  const users = userDirs(env, extra);
  if (spec.scope === "user") return users.find((u) => u.key === entry.key)?.names ?? [];
  const taken = users.flatMap((u) => u.names.map((n) => nativeOf(u.dir, n)));
  const names = [...new Set(instructionEntries(env, extra).flatMap((a) => a.project))].map(toCloneName);
  return names.filter((n) => !taken.some((t) => samePath(t, nativeOf(entry.folder, n))));
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function placements(
  spec: FileStoreSpec, env: Env, checkouts: Checkout[], extra: Record<string, InstructionSpec> = {},
): { folder: string; key?: string; project?: string }[] {
  if (spec.scope === "project") {
    const seen = new Set<string>();
    const out: { folder: string; project: string }[] = [];
    for (const c of checkouts) {
      const project = normalize(c.path);
      const dirs = c.worktrees.length ? c.worktrees : [c.path];
      for (const wt of dirs) {
        const folder = normalize(wt);
        if (seen.has(folder)) continue;
        seen.add(folder);
        out.push({ folder, project });
      }
    }
    return out;
  }
  return userDirs(env, extra).filter((u) => isDir(u.dir)).map((u) => ({ folder: u.dir, key: u.key }));
}

function nativeKind(folder: string, name: string): "file" | "link" | "none" {
  const parts = toNativeRel(name).split("/");
  let p = folder;
  for (const [i, part] of parts.entries()) {
    p = join(p, part);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return "none";
    }
    if (st.isSymbolicLink()) return "link";
    if (i === parts.length - 1) return st.isFile() ? "file" : "none";
  }
  return "none";
}

// Allowlisted names that exist here or were synced here; a symlinked one (CLAUDE.md -> AGENTS.md) is no slot and loses its base.
export function candidates(
  spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, state: MemoryState, env: Env, extra: Record<string, InstructionSpec> = {},
): string[] {
  return allowlist(spec, entry, env, extra).filter((n) => {
    const native = nativeOf(entry.folder, n);
    const kind = nativeKind(entry.folder, n);
    if (kind === "link") delete state.manifest[native];
    return kind === "file" || (kind === "none" && state.manifest[native] !== undefined);
  });
}

function repoAbove(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

const indexStamp = (top: string) => {
  try {
    const dotGit = join(top, ".git");
    let gitDir = dotGit;
    if (statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m) return null;
      gitDir = resolve(top, m[1]!.trim());
    }
    const s = statSync(join(gitDir, "index"));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
};

// Tracked status only changes with the index, so a pass reuses the answer until the index file is rewritten.
const trackedCache = new Map<string, { stamp: string; free: Set<string> }>();

// The names under folder that git does not track; "failed" when git could not tell, so the caller fails closed.
export async function untracked(folder: string, names: string[]): Promise<Set<string> | "failed"> {
  if (names.length === 0) return new Set();
  const top = repoAbove(folder);
  if (top === null) return new Set(names);
  const stamp = indexStamp(top);
  const id = `${folder}\0${names.join("\0")}`;
  const hit = trackedCache.get(id);
  if (stamp !== null && hit?.stamp === stamp) return hit.free;
  const natives = names.map((n) => nativeOf(folder, n));
  const tracked = await trackedPaths(folder, natives);
  if (tracked === null) return "failed";
  const free = new Set(names.filter((_, i) => !tracked.has(natives[i]!)));
  if (stamp !== null) trackedCache.set(id, { stamp, free });
  return free;
}

// A created file is listed in info/exclude so it stays out of `git status` and a pull that starts tracking it can replace it.
async function excludeCreated(root: string, name: string): Promise<void> {
  const file = await gitPath(root, "info/exclude");
  let current = "";
  try {
    current = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = mergeExclude(current, [...blockLines(current, EXCLUDE_MARKER), `/${toNativeRel(name)}`], EXCLUDE_MARKER);
  if (next === current) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${NAME}-${process.pid}`;
  writeFileSync(tmp, next);
  renameSync(tmp, file);
}

export interface FileHooks {
  writable: (entry: FolderEntry, names: string[]) => Promise<Set<string>>;
  beforeCreate: (entry: FolderEntry, name: string) => Promise<void>;
}

// copyOut's guard: git can start tracking a name during the exchange, so it is checked again right before the writes.
export function fileHooks(
  spec: FileStoreSpec, env: Env, onUnchecked: (folder: string) => void, extra: Record<string, InstructionSpec> = {},
): FileHooks {
  return {
    writable: async (entry, names) => {
      const allowed = new Set(allowlist(spec, entry, env, extra));
      const free = await untracked(entry.folder, names.filter((n) => allowed.has(n) && nativeKind(entry.folder, n) !== "link"));
      if (free !== "failed") return free;
      onUnchecked(entry.folder);
      return new Set();
    },
    beforeCreate: (entry, name) => (spec.scope === "project" ? excludeCreated(entry.folder, name) : Promise.resolve()),
  };
}

export interface CheckedPlacement {
  folder: string;
  key: string | null;
  syncs: string[];
  tracked: string[];
  unchecked?: true;
}

export async function checkFileStore(spec: FileStoreSpec, cfg: MemoryConfig, env: Env, checkouts: Checkout[]): Promise<CheckedPlacement[]> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const extra = cfg.instructions ?? {};
  const out: CheckedPlacement[] = [];
  for (const p of placements(spec, env, checkouts, extra)) {
    const present = allowlist(spec, { folder: p.folder, key: p.key ?? null }, env, extra).filter((n) => nativeKind(p.folder, n) === "file");
    if (present.length === 0 && p.key === undefined) continue;
    const key = p.key ?? (isExcluded(p.folder, cfg.excludePaths, env) ? null : await projectKey(p.project ?? p.folder, home).catch(() => null));
    const rels = (names: string[]) => names.map(toNativeRel);
    const free = key === null ? new Set<string>() : await untracked(p.folder, present);
    if (free === "failed") out.push({ folder: p.folder, key, syncs: [], tracked: [], unchecked: true });
    else out.push({ folder: p.folder, key, syncs: rels(present.filter((n) => free.has(n))), tracked: key === null ? [] : rels(present.filter((n) => !free.has(n))) });
  }
  return out;
}
