import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Change, NeedsYou, Unchanged } from "../output.js";

export interface Launch {
  node: string;
  cli: string;
}

export interface Step {
  changed: Change[];
  unchanged: Unchanged[];
  needsYou: NeedsYou[];
}

export const emptyStep = (): Step => ({ changed: [], unchanged: [], needsYou: [] });

export function addStep(into: Step, s: Step): Step {
  into.changed.push(...s.changed);
  into.unchanged.push(...s.unchanged);
  into.needsYou.push(...s.needsYou);
  return into;
}

const realOrNull = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

// R43: the node on PATH (an unversioned symlink such as /opt/homebrew/bin/node) when it is the running binary.
export function stableNode(execPath = process.execPath, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const real = realOrNull(execPath);
  const dirs = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  for (const d of dirs) {
    const p = join(d, platform === "win32" ? "node.exe" : "node");
    if (existsSync(p)) return real !== null && realOrNull(p) === real ? p : execPath;
  }
  return execPath;
}

export const installedLaunch = (): Launch => ({ node: stableNode(), cli: fileURLToPath(new URL("../cli.js", import.meta.url)) });

// Windows paths use forward slashes so the same text works in git's sh, bash and cmd.
export function quotePath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `"${p.replace(/\\/g, "/")}"`;
  return `"${p.replace(/(["\\$`])/g, "\\$1")}"`;
}

export const launchCommand = (l: Launch, args: string[], platform: NodeJS.Platform = process.platform) =>
  [quotePath(l.node, platform), quotePath(l.cli, platform), ...args].join(" ");

// Exits 0 with no output when cli.js is gone; process.argv[1] stays the cli path so the CLI still sees itself as main.
const GUARD = `-e "import(require('url').pathToFileURL(process.argv[1]).href).catch(()=>{})"`;

export const guardedCommand = (l: Launch, args: string[], platform: NodeJS.Platform = process.platform) =>
  [quotePath(l.node, platform), GUARD, quotePath(l.cli, platform), ...args].join(" ");

// An agent session's sync names the checkout it started in; the timer's and watcher's do not.
export const CHECKOUT_FLAG = "--checkout";

export type Spawner = typeof spawn;

export function spawnDetached(l: Launch, args: string[], spawner: Spawner = spawn): boolean {
  try {
    if (!existsSync(l.node) || !existsSync(l.cli)) return false;
    const child = spawner(l.node, [l.cli, ...args], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
