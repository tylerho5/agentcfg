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

export async function copyIn(
  clone: string, specs: StoreSpec[], state: MemoryState, now: Date, device: string,
): Promise<{ changed: string[]; conflicts: string[] }> {
  const changed: string[] = [];
  const conflicts: string[] = [];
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
        const versions = folders.map(({ folder }) => {
          const file = at(folder, rel);
          return { file, hash: sha(file) };
        });
        if (versions.every((v) => v.hash === null)) {
          if (!versions.some((v) => state.manifest[v.file] !== undefined)) continue;
          for (const v of versions) delete state.manifest[v.file];
          if (cloneHash !== null) {
            rmSync(cloneFile);
            changed.push(cloneRel);
          }
          continue;
        }
        const edits = versions
          .filter((v) => v.hash !== null && v.hash !== cloneHash && v.hash !== state.manifest[v.file])
          .map((v) => ({ ...v, mtime: statSync(v.file).mtimeMs }))
          .sort((x, y) => y.mtime - x.mtime);
        for (const v of versions) if (v.hash !== null && v.hash === cloneHash) state.manifest[v.file] = v.hash;
        if (edits.length === 0) continue;
        const [winner, ...rest] = edits;
        writeAtomic(cloneFile, readFileSync(winner!.file));
        changed.push(cloneRel);
        for (const v of edits) state.manifest[v.file] = v.hash!;
        const filed = new Set([winner!.hash]);
        for (const v of rest) {
          if (filed.has(v.hash)) continue;
          filed.add(v.hash);
          const conflictRel = `.conflicts/${spec.id}/${key}/${rel.replace(/\.md$/, "")}.${device}.${stamp(now)}.md`;
          writeAtomic(at(clone, conflictRel), readFileSync(v.file));
          conflicts.push(conflictRel);
        }
      }
    }
  }
  return { changed, conflicts };
}

export async function copyOut(
  clone: string, changed: string[], specs: StoreSpec[], state: MemoryState, env: Env,
  locate: (store: string, key: string) => Promise<string | null>,
): Promise<{ written: string[]; skipped: string[]; held: string[] }> {
  const written: string[] = [];
  const skipped: string[] = [];
  const held: string[] = [];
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
    for (const key of heldKeys) if (!todo.has(key)) todo.set(key, new Set());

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
      if (whole) {
        state.held = state.held.filter((h) => h !== heldId);
        for (const p of filesUnder(at(storeDir, key))) if (keyOf(`${key}/${p}`)?.key === key) rels.add(p);
      }
      for (const rel of [...rels].sort()) {
        if (skip(spec, rel)) continue;
        const cloneFile = at(storeDir, `${key}/${rel}`);
        const cloneHash = sha(cloneFile);
        for (const { folder } of folders) {
          const file = at(folder, rel);
          const hash = sha(file);
          const base = state.manifest[file];
          if (hash === cloneHash) {
            if (hash === null) delete state.manifest[file];
            else state.manifest[file] = hash;
          } else if (hash !== (base ?? null)) {
            skipped.push(file);
          } else if (cloneHash === null) {
            rmSync(file);
            delete state.manifest[file];
            written.push(file);
          } else {
            writeAtomic(file, readFileSync(cloneFile));
            state.manifest[file] = cloneHash;
            written.push(file);
          }
        }
      }
    }
  }
  return { written, skipped, held };
}
