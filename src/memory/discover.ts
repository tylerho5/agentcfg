import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { normalize } from "node:path";
import type { Env } from "../agents/registry.js";
import type { NeedsYou } from "../output.js";
import type { MemoryConfig } from "./config.js";
import { isExcluded, projectKey } from "./keys.js";
import { expandPath, type StoreSpec } from "./spec.js";
import type { FolderEntry, MemoryState } from "./state.js";
import { cachedRoot, listFolders, newPass, projectOf, type DiscoverPass } from "./strategies.js";

const UNRESOLVED_AFTER_MS = 10 * 60_000;
const RECHECK_MS = 5 * 60_000;

export interface Discovery {
  stores: Record<string, FolderEntry[]>;
  skipped: { id: string; error: string; absent?: boolean }[];
}

async function resolve(
  spec: StoreSpec, folder: string, prior: FolderEntry | undefined, cfg: MemoryConfig, env: Env, home: string,
  rootOf: (p: string) => Promise<string>, now: Date, pass: DiscoverPass,
): Promise<FolderEntry> {
  const entry: FolderEntry = {
    store: spec.id, folder, key: null, status: "pending", firstSeen: prior?.firstSeen ?? now.toISOString(), lastChecked: now.toISOString(),
  };
  const found = await projectOf(spec, folder, env, undefined, rootOf, pass);
  if (found === null) return entry;
  const root = normalize(await rootOf(found));
  entry.project = root;
  const key = isExcluded(root, cfg.excludePaths, env) ? null : await projectKey(root, home);
  if (key === null) return { ...entry, status: "excluded" };
  if (!existsSync(root)) return { ...entry, status: "gone" };
  return { ...entry, key, status: "mapped" };
}

export async function discover(cfg: MemoryConfig, state: MemoryState, env: Env, now: Date): Promise<Discovery> {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const result: Discovery = { stores: {}, skipped: [...cfg.storeErrors] };
  const pass = newPass();

  for (const spec of cfg.stores) {
    if (!spec.enabled) continue;
    try {
      const root = expandPath(spec.root, {}, env);
      if (!existsSync(root)) {
        result.skipped.push({ id: spec.id, error: `store root ${root} does not exist`, absent: true });
        continue;
      }
      const present = listFolders(spec, env);
      const known = Object.values(state.folders).filter((f) => f.store === spec.id).length;
      const listed = known === present.length && present.every((f) => state.folders[`${spec.id}:${f}`] !== undefined);
      const next: Record<string, FolderEntry> = {};
      for (const folder of present) {
        const id = `${spec.id}:${folder}`;
        const prior = state.folders[id];
        if (isExcluded(folder, cfg.excludeFolders, env)) {
          next[id] = { store: spec.id, folder, key: null, status: "excluded", firstSeen: prior?.firstSeen ?? now.toISOString() };
        } else if (prior?.status === "mapped" && prior.project !== undefined) {
          next[id] = existsSync(prior.project) ? prior : { ...prior, key: null, status: "gone" };
        } else if (listed && prior?.lastChecked !== undefined && now.getTime() - Date.parse(prior.lastChecked) < RECHECK_MS) {
          next[id] = prior;
        } else {
          next[id] = await resolve(spec, folder, prior, cfg, env, home, cachedRoot, now, pass);
        }
      }
      for (const id of Object.keys(state.folders)) if (state.folders[id]!.store === spec.id) delete state.folders[id];
      Object.assign(state.folders, next);
      result.stores[spec.id] = Object.values(next);
    } catch (e) {
      result.skipped.push({ id: spec.id, error: (e as Error).message });
    }
  }
  return result;
}

export function unresolvedNeedsYou(state: MemoryState, now: Date): NeedsYou[] {
  return Object.values(state.folders)
    .filter((f) => f.status === "pending" && now.getTime() - Date.parse(f.firstSeen) >= UNRESOLVED_AFTER_MS)
    .map((f) => ({
      reason_code: "memory_folder_unresolved",
      action: `Memory folder ${f.folder} has no known project yet; open a session in its project, delete the folder, or add it to [exclude].folders in memory.toml.`,
      agent: f.store,
      scope: f.folder,
    }));
}
