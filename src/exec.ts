import { execFile } from "node:child_process";

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  input?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

// Rejects only when the command could not run (ENOENT and the like); a non-zero exit resolves.
export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export const runCommand: Runner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { cwd: opts.cwd, env: opts.env, encoding: "utf8", windowsHide: true, timeout: opts.timeoutMs ?? 30_000 },
      (err, stdout, stderr) => {
        if (!err) return resolve({ status: 0, stdout, stderr });
        const e = err as NodeJS.ErrnoException;
        if (typeof e.code === "number") return resolve({ status: e.code, stdout, stderr });
        reject(err);
      },
    );
    child.stdin?.end(opts.input ?? "");
  });

export const commandMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
