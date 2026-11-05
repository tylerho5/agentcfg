import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configDir } from "./device.js";
import { storeBlock } from "./fsedit.js";
import type { NeedsYou } from "./output.js";

export interface State {
  file: string;
  links: Record<string, string>;
  keys: Record<string, string>;
  hashes: Record<string, string>;
}

export const stateFile = () => join(configDir(), "owned.json");

export function loadState(file = stateFile()): State {
  let raw: Partial<State> = {};
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { file, links: raw.links ?? {}, keys: raw.keys ?? {}, hashes: raw.hashes ?? {} };
}

// Returns the block instead of writing when the store is tracked: device data never lands in git.
export function saveState(state: State): NeedsYou | null {
  const blocked = storeBlock(state.file);
  if (blocked) return blocked;
  const { file, ...data } = state;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, ...data }, null, 2) + "\n");
  renameSync(tmp, file);
  return null;
}
