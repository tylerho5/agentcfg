import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { failure, gitEnv, runGit } from "../git.js";

export interface ConflictInput {
  store: string;
  key: string;
  file: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  oursDevice: string;
  theirsDevice: string;
  oursTime: string;
  theirsTime: string;
}

export type Resolution = { kind: "merged"; text: string } | { kind: "deleted" } | { kind: "fallback"; reason: string };

const INDEX = "MEMORY.md";
const LIST_LINE = /^\s*[-*]\s/;
const LINK_TARGET = /\]\(([^)\s]*\.md)\)/;

const targetOf = (line: string): string | null => {
  const m = line.match(LINK_TARGET);
  return m ? basename(m[1]!) : null;
};

export function mergeIndex(ours: string, theirs: string, existing: Set<string>): string {
  const lines = (s: string) => s.replace(/\n+$/, "").split("\n");
  const seen = new Set(lines(ours));
  const out: string[] = [];
  const add = (line: string) => {
    if (LIST_LINE.test(line)) {
      const target = targetOf(line);
      if (target && !existing.has(target)) return;
    }
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1]!.trim() === "")) return;
    out.push(line);
  };
  for (const line of lines(ours)) add(line);
  for (const line of lines(theirs)) {
    if (line.trim() === "" || seen.has(line)) continue;
    seen.add(line);
    add(line);
  }
  while (out.length && out[out.length - 1]!.trim() === "") out.pop();
  return out.length ? out.join("\n") + "\n" : "";
}

const at = (clone: string, rel: string) => join(clone, ...rel.split("/"));

async function git(clone: string, args: string[]) {
  const r = await runGit(clone, args);
  if (r.status !== 0) throw failure(args, r);
  return r;
}

function blob(clone: string, stage: number, path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["cat-file", "blob", `:${stage}:${path}`],
      { cwd: clone, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: gitEnv() },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

async function lastCommit(clone: string, side: string, path: string): Promise<{ device: string; time: string }> {
  const r = await git(clone, ["log", "-1", "--format=%an|%aI", side, "--", path]);
  const cut = r.stdout.lastIndexOf("|");
  return { device: r.stdout.slice(0, cut), time: r.stdout.slice(cut + 1) };
}

function split(path: string) {
  const parts = path.split("/");
  return { store: parts[0]!, file: parts[parts.length - 1]!, key: parts.slice(1, -1).join("/") };
}

async function resolveIndex(clone: string, path: string): Promise<void> {
  const ours = await blob(clone, 2, path);
  const theirs = await blob(clone, 3, path);
  const dir = dirname(path);
  const listed = await git(clone, ["ls-files", "--", dir]);
  const existing = new Set(listed.stdout.split("\n").filter((p) => p && dirname(p) === dir).map((p) => basename(p)));
  mkdirSync(dirname(at(clone, path)), { recursive: true });
  writeFileSync(at(clone, path), mergeIndex(ours ?? "", theirs ?? "", existing));
  await git(clone, ["add", "--", path]);
}

async function keepOurs(clone: string, path: string): Promise<string> {
  const ours = await blob(clone, 2, path);
  const theirs = await blob(clone, 3, path);
  if (ours === null) await git(clone, ["rm", "-q", "--force", "--", path]);
  else {
    writeFileSync(at(clone, path), ours);
    await git(clone, ["add", "--", path]);
  }
  const copy = `${path}.theirs`;
  if (theirs !== null) {
    writeFileSync(at(clone, copy), theirs);
    await git(clone, ["add", "--", copy]);
  }
  return copy;
}

const isFact = (path: string) => path.split("/").length >= 3 && !path.startsWith(".conflicts/");

export async function mergeFetched(
  clone: string,
  ref: string,
  resolve: (c: ConflictInput) => Promise<Resolution>,
  fallback: (c: ConflictInput) => string,
): Promise<{ commit: string; resolved: string[]; fellBack: string[] }> {
  const head = async () => (await git(clone, ["rev-parse", "HEAD"])).stdout;
  const theirsSha = (await git(clone, ["rev-parse", `${ref}^{commit}`])).stdout;
  const empty = async () => ({ commit: await head(), resolved: [], fellBack: [] });

  if ((await runGit(clone, ["merge-base", "--is-ancestor", theirsSha, "HEAD"])).status === 0) return empty();
  if ((await runGit(clone, ["merge-base", "--is-ancestor", "HEAD", theirsSha])).status === 0) {
    await git(clone, ["merge", "--ff-only", "-q", theirsSha]);
    return empty();
  }

  const resolved: string[] = [];
  const fellBack: string[] = [];
  const merge = await runGit(clone, ["merge", "--no-ff", "--no-commit", "-q", "-X", "no-renames", theirsSha]);
  try {
    const unmerged = (await git(clone, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout
      .split("\0")
      .filter(Boolean);
    if (merge.status !== 0 && unmerged.length === 0) throw failure(["merge"], merge);

    const facts = unmerged.filter((p) => basename(p) !== INDEX && isFact(p));
    for (const path of unmerged.filter((p) => basename(p) !== INDEX && !isFact(p))) fellBack.push(await keepOurs(clone, path));
    for (const path of facts) {
      const [ours, theirs] = await Promise.all([lastCommit(clone, "HEAD", path), lastCommit(clone, theirsSha, path)]);
      const input: ConflictInput = {
        ...split(path),
        base: await blob(clone, 1, path),
        ours: await blob(clone, 2, path),
        theirs: await blob(clone, 3, path),
        oursDevice: ours.device,
        theirsDevice: theirs.device,
        oursTime: ours.time,
        theirsTime: theirs.time,
      };
      const res = await resolve(input);
      if (res.kind === "deleted") await git(clone, ["rm", "-q", "--force", "--", path]);
      else if (res.kind === "merged") {
        writeFileSync(at(clone, path), res.text);
        await git(clone, ["add", "--", path]);
      } else {
        fellBack.push(fallback(input));
        await git(clone, ["add", "-A"]);
        continue;
      }
      resolved.push(path);
    }
    for (const path of unmerged.filter((p) => basename(p) === INDEX && isFact(p))) {
      await resolveIndex(clone, path);
      resolved.push(path);
    }

    await git(clone, ["add", "-A"]);
    await git(clone, ["commit", "-q", "--no-verify", "-m", `agentcfg: memory merge from ${ref}`]);
    return { commit: await head(), resolved, fellBack };
  } catch (err) {
    await runGit(clone, ["merge", "--abort"]).catch(() => undefined);
    throw err;
  }
}
