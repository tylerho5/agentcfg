import { execFile } from "node:child_process";
import { normalize } from "node:path";

export function runGit(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
}

const native = (p: string) => normalize(p);

export async function gitPath(dir: string, rel: string): Promise<string> {
  const out = await runGit(dir, ["rev-parse", "--path-format=absolute", "--git-path", rel]);
  if (!out) throw new Error(`not a git repository: ${dir}`);
  return native(out);
}

export async function commonGitDir(dir: string): Promise<string> {
  const out = await runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!out) throw new Error(`not a git repository: ${dir}`);
  return native(out);
}

export async function listWorktrees(repo: string): Promise<string[]> {
  const out = await runGit(repo, ["worktree", "list", "--porcelain"]);
  if (!out) return [];
  const paths: string[] = [];
  for (const block of out.split(/\r?\n\r?\n/)) {
    let path: string | null = null;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (path && !prunable) paths.push(native(path));
  }
  return paths;
}
