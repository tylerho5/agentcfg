import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { repoIdentity } from "./identity.js";
import { CONFIG_DIR_NAME, DEVICE_FILE } from "./name.js";
import { listWorktrees } from "./worktrees.js";

export interface Device {
  device: string;
  repo: string;
  searchRoots: string[];
  linkKind: "symlink" | "junction";
  memoryRepo?: string;
}

export interface Checkout {
  path: string;
  identity: string | null;
  worktrees: string[];
}

export const configDir = () => join(homedir(), ".config", CONFIG_DIR_NAME);

export function expandHome(p: string): string {
  const m = /^(~|\{home\})(?=$|[\\/])/.exec(p);
  return resolve(m ? homedir() + p.slice(m[0].length) : p);
}

export function loadDevice(file = join(configDir(), DEVICE_FILE)): Device {
  const t = parseToml(readFileSync(file, "utf8")) as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof t[k] !== "string") throw new Error(`${file}: ${k} must be a string`);
    return t[k] as string;
  };
  const roots = t.search_roots ?? [];
  if (!Array.isArray(roots) || !roots.every((r) => typeof r === "string")) {
    throw new Error(`${file}: search_roots must be an array of strings`);
  }
  const linkKind = t.link_kind ?? "symlink";
  if (linkKind !== "symlink" && linkKind !== "junction") throw new Error(`${file}: link_kind must be symlink or junction`);
  if (t.memory_repo !== undefined && typeof t.memory_repo !== "string") throw new Error(`${file}: memory_repo must be a string`);
  return {
    device: str("device"), repo: expandHome(str("repo")), searchRoots: roots.map(expandHome), linkKind,
    ...(t.memory_repo !== undefined ? { memoryRepo: expandHome(t.memory_repo as string) } : {}),
  };
}

export function listLibrary(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const dirs = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  };
  const add = (name: string, dir: string) => {
    if (!out.has(name) && existsSync(join(dir, "SKILL.md"))) out.set(name, dir);
  };
  for (const name of dirs(repoDir)) add(name, join(repoDir, name));
  const installed = join(repoDir, "installed");
  for (const author of dirs(installed)) {
    for (const name of dirs(join(installed, author))) add(name, join(installed, author, name));
  }
  return out;
}

const SKIP = (name: string) => name.startsWith(".") || name === "node_modules";

export async function checkoutAt(dir: string): Promise<Checkout> {
  const worktrees = (await listWorktrees(dir)).map((w) => realpathSync(w));
  return { path: worktrees[0] ?? realpathSync(dir), identity: await repoIdentity(dir), worktrees };
}

export async function discoverCheckouts(device: Device, depth = 3): Promise<Checkout[]> {
  const found = new Set<string>();
  const walk = (dir: string, level: number) => {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      if (statSync(git).isDirectory()) found.add(realpathSync(dir));
      return;
    }
    if (level >= depth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !SKIP(e.name)) walk(join(dir, e.name), level + 1);
  };
  for (const root of device.searchRoots) walk(root, 0);
  return Promise.all([...found].sort().map(checkoutAt));
}
