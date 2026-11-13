import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { builtinAgents, type Env } from "../agents/registry.js";
import type { Checkout } from "../device.js";
import { blockLines, mergeExclude } from "../gitexclude.js";
import { NAME } from "../name.js";
import { trackedPaths } from "../render/links.js";
import { gitPath } from "../worktrees.js";
import type { MemoryConfig } from "./config.js";
import { isExcluded, projectKey, samePath } from "./keys.js";
import { expandPath, type FileStoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";

export const USER_INSTRUCTIONS: FileStoreSpec = { kind: "files", id: "user-instructions", scope: "user", enabled: true };
export const PROJECT_INSTRUCTIONS: FileStoreSpec = { kind: "files", id: "project-instructions", scope: "project", enabled: true };
export const FILE_STORES: readonly FileStoreSpec[] = [USER_INSTRUCTIONS, PROJECT_INSTRUCTIONS];

const EXCLUDE_MARKER = `${NAME}-memory`;

// A native rel as one clone path segment (".claude/CLAUDE.md" <-> ".claude%2FCLAUDE.md"), so a clone path splits at its last "/".
export const toCloneName = (rel: string): string => rel.replace(/%/g, "%25").replace(/\//g, "%2F");
export const toNativeRel = (name: string): string => name.replace(/%(2F|25)/gi, (m) => (m.toUpperCase() === "%2F" ? "/" : "%"));
export const nativeOf = (folder: string, name: string): string => join(folder, ...toNativeRel(name).split("/"));

const agents = (env: Env) => Object.values(builtinAgents(env));

export function userDirs(env: Env): { key: string; dir: string; names: string[] }[] {
  return agents(env).flatMap((a) => {
    const user = a.instructions?.user;
    return user ? [{ key: a.id, dir: normalize(expandPath(user.dir, {}, env)), names: user.files.map(toCloneName) }] : [];
  });
}

// A project placement leaves out natives that belong to a user placement (~ or ~/.claude checked out as a repo).
export function allowlist(spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, env: Env): string[] {
  const users = userDirs(env);
  if (spec.scope === "user") return users.find((u) => u.key === entry.key)?.names ?? [];
  const taken = users.flatMap((u) => u.names.map((n) => nativeOf(u.dir, n)));
  const names = [...new Set(agents(env).flatMap((a) => a.instructions?.project ?? []))].map(toCloneName);
  return names.filter((n) => !taken.some((t) => samePath(t, nativeOf(entry.folder, n))));
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function placements(spec: FileStoreSpec, env: Env, checkouts: Checkout[]): { folder: string; key?: string }[] {
  if (spec.scope === "project") return checkouts.map((c) => ({ folder: normalize(c.path) }));
  return userDirs(env).filter((u) => isDir(u.dir)).map((u) => ({ folder: u.dir, key: u.key }));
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
export function candidates(spec: FileStoreSpec, entry: Pick<FolderEntry, "folder" | "key">, state: MemoryState, env: Env): string[] {
  return allowlist(spec, entry, env).filter((n) => {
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
    const s = statSync(join(top, ".git", "index"));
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
export function fileHooks(spec: FileStoreSpec, env: Env, onUnchecked: (folder: string) => void): FileHooks {
  return {
    writable: async (entry, names) => {
      const allowed = new Set(allowlist(spec, entry, env));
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
  const out: CheckedPlacement[] = [];
  for (const p of placements(spec, env, checkouts)) {
    const present = allowlist(spec, { folder: p.folder, key: p.key ?? null }, env).filter((n) => nativeKind(p.folder, n) === "file");
    if (present.length === 0 && p.key === undefined) continue;
    const key = p.key ?? (isExcluded(p.folder, cfg.excludePaths, env) ? null : await projectKey(p.folder, home).catch(() => null));
    const rels = (names: string[]) => names.map(toNativeRel);
    const free = key === null ? new Set<string>() : await untracked(p.folder, present);
    if (free === "failed") out.push({ folder: p.folder, key, syncs: [], tracked: [], unchecked: true });
    else out.push({ folder: p.folder, key, syncs: rels(present.filter((n) => free.has(n))), tracked: key === null ? [] : rels(present.filter((n) => !free.has(n))) });
  }
  return out;
}
