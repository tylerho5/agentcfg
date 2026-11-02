import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NAME } from "./name.js";
import { runGit } from "./git.js";

export class TrackedPathError extends Error {
  constructor(readonly path: string) {
    super(`${path} is tracked by git`);
    this.name = "TrackedPathError";
  }
}

async function isTracked(path: string): Promise<boolean> {
  const r = await runGit(dirname(path), ["ls-files", "--error-unmatch", "--", basename(path)]).catch(() => null);
  return r?.status === 0;
}

async function realTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export class EditConflictError extends Error {
  constructor(readonly path: string) {
    super(`${path} kept changing while ${NAME} was writing it`);
    this.name = "EditConflictError";
  }
}

export type Transform = (current: string | null) => string | null | undefined;

export interface EditOptions {
  beforeReplace?: (path: string) => void | Promise<void>;
}

// undefined keeps the file, null deletes it. Re-reads before replacing and retries once if the file moved underneath.
export async function editFile(given: string, transform: Transform, opts: EditOptions = {}): Promise<boolean> {
  const path = await realTarget(given);
  if (await isTracked(path)) throw new TrackedPathError(given);
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await readOrNull(path);
    const next = transform(current);
    if (next === undefined || next === current) return false;
    if (next === null) {
      await opts.beforeReplace?.(path);
      if ((await readOrNull(path)) !== current) continue;
      await rm(path, { force: true });
      return true;
    }
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${NAME}-${process.pid}`;
    const mode = (await stat(path).catch(() => null))?.mode;
    await writeFile(tmp, next);
    if (mode !== undefined) await chmod(tmp, mode & 0o7777);
    await opts.beforeReplace?.(path);
    if ((await readOrNull(path)) !== current) {
      await rm(tmp, { force: true });
      continue;
    }
    await rename(tmp, path);
    return true;
  }
  throw new EditConflictError(given);
}
