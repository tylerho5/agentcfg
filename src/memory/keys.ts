import { basename, dirname } from "node:path";
import type { Env } from "../agents/registry.js";
import { runGit } from "../git.js";
import { remoteIdentity } from "../identity.js";
import { commonGitDir } from "../worktrees.js";
import { matchGlob } from "./glob.js";
import { expandPath } from "./spec.js";

const slashes = (p: string) => p.replace(/\\/g, "/");
const isWindowsPath = (p: string) => /^[A-Za-z]:/.test(p);

export async function projectRoot(path: string): Promise<string> {
  try {
    const common = await commonGitDir(path);
    if (basename(common) === ".git") return dirname(common);
  } catch {
    return path;
  }
  try {
    const top = await runGit(path, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
    if (top.status === 0 && top.stdout) return top.stdout;
  } catch {}
  return path;
}

export async function projectKey(root: string, home: string): Promise<string | null> {
  const identity = await remoteIdentity(root).catch(() => null);
  if (identity) return identity;
  const dir = slashes(root).replace(/\/+$/, "");
  const base = slashes(home).replace(/\/+$/, "");
  const fold = isWindowsPath(dir) ? (s: string) => s.toLowerCase() : (s: string) => s;
  if (fold(dir) === fold(base)) return "home";
  if (!fold(dir).startsWith(`${fold(base)}/`)) return null;
  return `home/${dir.slice(base.length + 1)}`;
}

export function isExcluded(path: string, patterns: string[], env: Env): boolean {
  const target = slashes(path);
  return patterns.some((pattern) => {
    const expanded = slashes(expandPath(pattern.replace(/%TEMP%/gi, () => env.TEMP ?? "%TEMP%"), {}, env));
    return isWindowsPath(expanded) || isWindowsPath(target)
      ? matchGlob(expanded.toLowerCase(), target.toLowerCase())
      : matchGlob(expanded, target);
  });
}
