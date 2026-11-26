import { existsSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Env } from "../agents/registry.js";
import { runGit } from "../git.js";
import { remoteIdentity } from "../identity.js";
import { commonGitDir } from "../worktrees.js";
import { matchGlob } from "./glob.js";
import { expandPath } from "./spec.js";

const slashes = (p: string) => p.replace(/\\/g, "/");
const isWindowsPath = (p: string) => /^[A-Za-z]:/.test(p);
const fold = (a: string, b: string): [string, string] =>
  isWindowsPath(a) || isWindowsPath(b) ? [a.toLowerCase(), b.toLowerCase()] : [a, b];

export function samePath(a: string, b: string): boolean {
  const [x, y] = fold(slashes(a).replace(/\/+$/, ""), slashes(b).replace(/\/+$/, ""));
  return x === y;
}

export function isWithin(root: string, path: string): boolean {
  const [r, p] = fold(slashes(root).replace(/\/+$/, ""), slashes(path).replace(/\/+$/, ""));
  return p === r || p.startsWith(`${r}/`);
}

const BAD_SEGMENT = /^\.{1,2}$|[<>:"|?*\\\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const validKey = (key: string) => key.split("/").every((s) => s !== "" && !BAD_SEGMENT.test(s));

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

// Throws when the remote lookup fails on an existing folder, so a caller can tell a failed lookup from a project with no remote.
export async function projectKey(root: string, home: string): Promise<string | null> {
  const lookup = remoteIdentity(root).catch((e: unknown) => {
    if (existsSync(root)) throw e;
    return null;
  });
  const identity = (await lookup)?.replace(/^([^/:]+):\d+\//, "$1/");
  if (identity && /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\//.test(identity) && validKey(identity)) return identity;
  const dir = slashes(root).replace(/\/+$/, "");
  const base = slashes(home).replace(/\/+$/, "");
  const [d, b] = fold(dir, base);
  if (d === b) return "home";
  if (!d.startsWith(`${b}/`)) return null;
  const key = `home/${dir.slice(base.length + 1)}`;
  return validKey(key) ? key : null;
}

function temps(env: Env): string[] {
  const temp = env.TEMP;
  if (!temp) return ["%TEMP%"];
  try {
    const long = realpathSync.native(temp);
    return long === temp ? [temp] : [temp, long];
  } catch {
    return [temp];
  }
}

export function isExcluded(path: string, patterns: string[], env: Env): boolean {
  const target = slashes(path);
  return patterns.some((pattern) =>
    (/%TEMP%/i.test(pattern) ? temps(env) : [""]).some((temp) => {
      const [p, t] = fold(slashes(expandPath(pattern.replace(/%TEMP%/gi, () => temp), {}, env)), target);
      return matchGlob(p, t);
    }));
}
