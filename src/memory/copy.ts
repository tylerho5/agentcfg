import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, sep } from "node:path";
import type { Env } from "../agents/registry.js";
import { matchGlob } from "./glob.js";
import type { StoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";
import { folderFor } from "./strategies.js";

// state.manifest: native file path -> sha256 of the content last copied to or from it, so each native folder is guarded on its own.

const TEMP = /^\..+\.agentcfg-\d+\.tmp$/;

const slashes = (p: string) => p.replace(/\\/g, "/");
const at = (base: string, rel: string) => join(base, ...rel.split("/"));
const sha = (file: string): string | null => {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
};
const skip = (spec: StoreSpec, rel: string) =>
  TEMP.test(basename(rel)) || spec.exclude.some((p) => matchGlob(p, rel) || matchGlob(p, basename(rel)));

function filesUnder(dir: string, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.isDirectory()) return filesUnder(join(dir, e.name), `${prefix}${e.name}/`);
    return e.isFile() ? [`${prefix}${e.name}`] : [];
  });
}

function mappedByKey(state: MemoryState, spec: StoreSpec): Map<string, FolderEntry[]> {
  const out = new Map<string, FolderEntry[]>();
  for (const f of Object.values(state.folders)) {
    if (f.store !== spec.id || f.status !== "mapped" || f.key === null) continue;
    out.set(f.key, [...(out.get(f.key) ?? []), f]);
  }
  return out;
}

function writeAtomic(file: string, data: Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.agentcfg-${process.pid}.tmp`);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const mtime = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};
const hasManifest = (state: MemoryState, folder: string) => {
  const prefix = folder.endsWith(sep) ? folder : folder + sep;
  return Object.keys(state.manifest).some((m) => m.startsWith(prefix));
};

export function conflictPath(clone: string, store: string, key: string, file: string, device: string, now: Date): string {
  const stem = `${[".conflicts", store, ...(key ? [key] : []), file.replace(/\.md$/, "")].join("/")}.${device}.${stamp(now)}`;
  let rel = `${stem}.md`;
  for (let n = 2; existsSync(at(clone, rel)); n++) rel = `${stem}.${n}.md`;
  return rel;
}

export interface Collision {
  store: string;
  key: string;
  file: string;
  native: string | null;
  clone: string;
}

export async function copyIn(
  clone: string, specs: StoreSpec[], state: MemoryState, now: Date, device: string,
  collide?: (c: Collision) => Promise<string | null>,
): Promise<{ changed: string[]; conflicts: string[] }> {
  const changed: string[] = [];
  const conflicts: string[] = [];
  const fileConflict = (store: string, key: string, rel: string, data: Buffer | string) => {
    const path = conflictPath(clone, store, key, rel, device, now);
    writeAtomic(at(clone, path), Buffer.from(data));
    conflicts.push(path);
  };
  const resolve = collide ?? (async (c: Collision) => {
    fileConflict(c.store, c.key, c.file, c.clone);
    return c.native;
  });

  for (const spec of specs) {
    if (!spec.enabled) continue;
    for (const [key, folders] of mappedByKey(state, spec)) {
      const rels = new Set<string>();
      for (const { folder } of folders) {
        for (const rel of filesUnder(folder)) rels.add(rel);
        const prefix = folder.endsWith(sep) ? folder : folder + sep;
        for (const m of Object.keys(state.manifest)) if (m.startsWith(prefix)) rels.add(slashes(m.slice(prefix.length)));
      }
      for (const rel of [...rels].sort()) {
        if (skip(spec, rel)) continue;
        const cloneRel = `${spec.id}/${key}/${rel}`;
        const cloneFile = at(clone, cloneRel);
        const cloneHash = sha(cloneFile);
        const setClone = async (native: Buffer | null, bases: (string | undefined)[]) => {
          let keep: Buffer | null = native;
          if (cloneHash !== null && !bases.includes(cloneHash)) {
            const kept = await resolve({
              store: spec.id, key, file: rel, native: native?.toString("utf8") ?? null, clone: readFileSync(cloneFile, "utf8"),
            });
            keep = kept === null ? null : Buffer.from(kept);
          }
          if (keep === null) {
            if (cloneHash === null) return;
            rmSync(cloneFile);
          } else {
            if (createHash("sha256").update(keep).digest("hex") === cloneHash) return;
            writeAtomic(cloneFile, keep);
          }
          changed.push(cloneRel);
        };
        const versions = folders.map(({ folder }) => {
          const file = at(folder, rel);
          return { file, hash: sha(file) };
        });
        if (versions.every((v) => v.hash === null)) {
          const bases = versions.map((v) => state.manifest[v.file]);
          if (bases.every((b) => b === undefined)) continue;
          for (const v of versions) delete state.manifest[v.file];
          await setClone(null, bases);
          continue;
        }
        const edits = versions
          .filter((v) => v.hash !== null && v.hash !== cloneHash && v.hash !== state.manifest[v.file])
          .map((v) => ({ ...v, mtime: mtime(v.file) }))
          .sort((x, y) => y.mtime - x.mtime);
        for (const v of versions) if (v.hash !== null && v.hash === cloneHash) state.manifest[v.file] = v.hash;
        if (edits.length === 0) continue;
        const [winner, ...rest] = edits;
        await setClone(readFileSync(winner!.file), [state.manifest[winner!.file]]);
        for (const v of edits) state.manifest[v.file] = v.hash!;
        const filed = new Set([winner!.hash]);
        for (const v of rest) {
          if (filed.has(v.hash)) continue;
          filed.add(v.hash);
          fileConflict(spec.id, key, rel, readFileSync(v.file));
        }
      }
    }
  }
  return { changed, conflicts };
}

export async function copyOut(
  clone: string, changed: string[], specs: StoreSpec[], state: MemoryState, env: Env,
  locate: (store: string, key: string) => Promise<string | null>,
  retryHeld: (key: string) => boolean = () => true,
): Promise<{ written: string[]; skipped: string[]; held: string[]; failed: { file: string; error: string }[] }> {
  const written: string[] = [];
  const skipped: string[] = [];
  const held: string[] = [];
  const failed: { file: string; error: string }[] = [];
  for (const spec of specs) {
    if (!spec.enabled) continue;
    const storeDir = join(clone, spec.id);
    const mapped = mappedByKey(state, spec);
    const heldKeys = state.held.filter((h) => h.startsWith(`${spec.id}/`)).map((h) => h.slice(spec.id.length + 1));
    const known = new Set([...mapped.keys(), ...heldKeys]);
    const keyOf = (path: string): { key: string; rel: string } | null => {
      const parts = path.split("/");
      for (let i = parts.length - 1; i >= 1; i--) {
        const key = parts.slice(0, i).join("/");
        if (known.has(key) || existsSync(at(storeDir, `${key}/${spec.index}`))) return { key, rel: parts.slice(i).join("/") };
      }
      return parts.length > 1 ? { key: parts.slice(0, -1).join("/"), rel: parts.at(-1)! } : null;
    };

    const todo = new Map<string, Set<string>>();
    const add = (key: string, rel: string) => todo.set(key, (todo.get(key) ?? new Set()).add(rel));
    for (const path of changed) {
      if (!path.startsWith(`${spec.id}/`)) continue;
      const found = keyOf(path.slice(spec.id.length + 1));
      if (found) add(found.key, found.rel);
    }
    for (const key of heldKeys) if (!todo.has(key) && retryHeld(key)) todo.set(key, new Set());
    for (const [key, folders] of mapped) {
      if (!todo.has(key) && folders.some((f) => !hasManifest(state, f.folder))) todo.set(key, new Set());
    }

    for (const [key, rels] of todo) {
      const heldId = `${spec.id}/${key}`;
      let folders = mapped.get(key) ?? [];
      const whole = !known.has(key) || heldKeys.includes(key);
      if (folders.length === 0) {
        const root = await locate(spec.id, key);
        if (root === null) {
          if (!state.held.includes(heldId)) state.held.push(heldId);
          held.push(heldId);
          continue;
        }
        const folder = normalize(await folderFor(spec, root, env));
        mkdirSync(folder, { recursive: true });
        const entry: FolderEntry = { store: spec.id, folder, key, status: "mapped", firstSeen: new Date().toISOString(), project: root };
        state.folders[`${spec.id}:${folder}`] = entry;
        folders = [entry];
        mapped.set(key, folders);
        known.add(key);
      }
      if (whole) state.held = state.held.filter((h) => h !== heldId);
      const fresh = new Set(folders.filter((f) => whole || !hasManifest(state, f.folder)).map((f) => f.folder));
      const all = new Set(rels);
      if (fresh.size > 0) for (const p of filesUnder(at(storeDir, key))) if (keyOf(`${key}/${p}`)?.key === key) all.add(p);
      for (const rel of [...all].sort()) {
        if (skip(spec, rel)) continue;
        const cloneFile = at(storeDir, `${key}/${rel}`);
        const cloneHash = sha(cloneFile);
        for (const { folder } of folders) {
          if (!rels.has(rel) && !fresh.has(folder)) continue;
          const file = at(folder, rel);
          const hash = sha(file);
          const base = state.manifest[file];
          if (hash === cloneHash) {
            if (hash === null) delete state.manifest[file];
            else state.manifest[file] = hash;
          } else if (hash !== (base ?? null)) {
            skipped.push(file);
          } else {
            try {
              if (cloneHash === null) rmSync(file);
              else writeAtomic(file, readFileSync(cloneFile));
            } catch (e) {
              failed.push({ file, error: e instanceof Error ? e.message : String(e) });
              continue;
            }
            if (cloneHash === null) delete state.manifest[file];
            else state.manifest[file] = cloneHash;
            written.push(file);
          }
        }
      }
    }
  }
  return { written, skipped, held, failed };
}
