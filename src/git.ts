import { execFile } from "node:child_process";

export class GitError extends Error {
  constructor(message: string, readonly cause_?: unknown) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  bin?: string;
  timeoutMs?: number;
}

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

const STRIPPED_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}

export function runGit(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      opts.bin ?? "git",
      args,
      { cwd, encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs ?? 10_000, env: gitEnv() },
      (err, stdout, stderr) => {
        if (!err) return resolve({ status: 0, stdout: stdout.trim(), stderr });
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (typeof e.code === "number") return resolve({ status: e.code, stdout: stdout.trim(), stderr });
        const why = e.killed || e.signal ? "timed out" : (e.code ?? e.message);
        reject(new GitError(`git ${args[0] ?? ""} failed: ${why}`, err));
      },
    );
  });
}

export const isNotRepo = (r: GitResult) => r.status === 128 && /not a git repository/i.test(r.stderr);

export function failure(args: string[], r: GitResult): GitError {
  return new GitError(`git ${args[0] ?? ""} exited ${r.status}: ${r.stderr.trim()}`);
}
