import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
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

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export type Transform = (current: string | null) => string | null | undefined;

// undefined keeps the file, null deletes it. Re-reads before replacing and retries once if the file moved underneath.
export async function editFile(path: string, transform: Transform): Promise<boolean> {
  if (await isTracked(path)) throw new TrackedPathError(path);
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await readOrNull(path);
    const next = transform(current);
    if (next === undefined || next === current) return false;
    if (next === null) {
      if ((await readOrNull(path)) !== current) continue;
      await rm(path, { force: true });
      return true;
    }
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${NAME}-${process.pid}`;
    await writeFile(tmp, next);
    if ((await readOrNull(path)) !== current) {
      await rm(tmp, { force: true });
      continue;
    }
    await rename(tmp, path);
    return true;
  }
  throw new Error(`${path} kept changing while ${NAME} was writing it`);
}
