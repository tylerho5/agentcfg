import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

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

export interface RunnerHost {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  execFile?: typeof execFile;
}

const META = /([()\][%!^"`<>&|;, *?])/g;

// cmd.exe quoting for an argument a .cmd/.bat shim passes on through %* (cross-spawn's algorithm).
function cmdArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(META, "^$1").replace(META, "^$1");
}

function resolveWindows(cmd: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string | null {
  const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
  const hasExt = exts.some((e) => cmd.toLowerCase().endsWith(e));
  const dirs = /[\\/]/.test(cmd) ? [""] : (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  for (const d of dirs) {
    const base = d ? win32.join(d, cmd) : cmd;
    for (const p of hasExt ? [base] : exts.map((e) => base + e)) if (exists(p)) return p;
  }
  return null;
}

export function makeRunner(host: RunnerHost = {}): Runner {
  const platform = host.platform ?? process.platform;
  const exec = host.execFile ?? execFile;
  return (cmd, args, opts = {}) =>
    new Promise((resolve, reject) => {
      let file = cmd;
      let argv = args;
      let verbatim = false;
      if (platform === "win32") {
        const env = opts.env ?? host.env ?? process.env;
        const found = resolveWindows(cmd, env, host.exists ?? existsSync);
        if (found && /\.(cmd|bat)$/i.test(found)) {
          if (args.some((a) => /[\r\n]/.test(a))) return reject(new Error(`cannot pass a line break to ${win32.basename(found)}`));
          const line = [win32.normalize(found).replace(META, "^$1"), ...args.map(cmdArg)].join(" ");
          file = env.ComSpec ?? env.COMSPEC ?? "cmd.exe";
          argv = ["/d", "/s", "/c", `"${line}"`];
          verbatim = true;
        } else if (found) file = found;
      }
      const child = exec(
        file,
        argv,
        { cwd: opts.cwd, env: opts.env, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: verbatim, timeout: opts.timeoutMs ?? 30_000 },
        (err, stdout, stderr) => {
          if (!err) return resolve({ status: 0, stdout, stderr });
          const e = err as NodeJS.ErrnoException;
          if (typeof e.code === "number") return resolve({ status: e.code, stdout, stderr });
          reject(err);
        },
      );
      child.stdin?.end(opts.input ?? "");
    });
}

export const runCommand: Runner = makeRunner();

export const commandMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
