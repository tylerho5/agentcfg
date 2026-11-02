import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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

export const installedLaunch = (): Launch => ({ node: process.execPath, cli: fileURLToPath(new URL("../cli.js", import.meta.url)) });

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
