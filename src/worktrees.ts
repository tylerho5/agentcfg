import { normalize, relative, sep } from "node:path";
import { failure, GitError, isNotRepo, runGit, type GitOptions } from "./git.js";
import { indexKey, indexView, tracks } from "./gitindex.js";

async function revParse(dir: string, args: string[], opts?: GitOptions): Promise<string> {
  const full = ["rev-parse", "--path-format=absolute", ...args];
  const r = await runGit(dir, full, opts);
  if (r.status !== 0) throw isNotRepo(r) ? new GitError(`not a git repository: ${dir}`) : failure(full, r);
  return normalize(r.stdout);
}

export const gitPath = (dir: string, rel: string, opts?: GitOptions) =>
  revParse(dir, ["--git-path", rel], opts);

export const commonGitDir = (dir: string, opts?: GitOptions) => revParse(dir, ["--git-common-dir"], opts);

export async function listWorktrees(repo: string, opts?: GitOptions): Promise<string[]> {
  const args = ["worktree", "list", "--porcelain"];
  const r = await runGit(repo, args, opts);
  if (isNotRepo(r)) return [];
  if (r.status !== 0) throw failure(args, r);
  const paths: string[] = [];
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    let path: string | null = null;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (path && !prunable) paths.push(normalize(path));
  }
  return paths;
}

export async function trackedPaths(worktree: string, paths: string[]): Promise<Set<string> | null> {
  if (paths.length === 0) return new Set();
  const rels = paths.map((p) => relative(worktree, p).split(sep).join("/"));
  const at = await indexView(worktree);
  const keys = at ? rels.map((r) => indexKey(at, r)) : [];
  if (at && keys.every((k) => k !== null)) return new Set(paths.filter((_, i) => tracks(at.view, keys[i]!)));
  const r = await runGit(worktree, ["--literal-pathspecs", "ls-files", "-z", "--", ...rels]).catch(() => null);
  if (r?.status !== 0) return null;
  const files = r.stdout.split("\0").filter(Boolean);
  return new Set(paths.filter((_, i) => files.some((f) => f === rels[i] || f.startsWith(`${rels[i]}/`))));
}
