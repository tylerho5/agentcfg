// Imports only node: modules and the dialect table, so a tool call pays for one bare node start.
import { spawnSync } from "node:child_process";
import { DIALECTS } from "./dialects.js";

export interface RunnerArgs {
  agent: string;
  name: string;
  timeout: number;
  tools: string[] | null;
  command: string;
  args: string[];
}

export const DEFAULT_TIMEOUT = 10;

// <agent> <name> [--timeout <seconds>] [--tools <a,b>] -- <command> [args...]
export function parseRunnerArgs(argv: string[]): RunnerArgs | null {
  const split = argv.indexOf("--");
  if (split < 2 || split === argv.length - 1) return null;
  const [agent, name, ...flags] = argv.slice(0, split) as [string, string, ...string[]];
  let timeout = DEFAULT_TIMEOUT;
  let tools: string[] | null = null;
  for (let i = 0; i < flags.length; i += 2) {
    if (flags[i] === "--timeout" && Number(flags[i + 1]) > 0) timeout = Number(flags[i + 1]);
    else if (flags[i] === "--tools" && flags[i + 1] !== undefined) tools = flags[i + 1]!.split(",").filter(Boolean);
  }
  return { agent, name, timeout, tools, command: argv[split + 1]!, args: argv.slice(split + 2) };
}

export const silentFor = (agent: string): string => DIALECTS[agent]?.silent ?? "";

// The stdout to give the agent. Anything that goes wrong shows the model nothing: a hook never fails the tool call.
export function runHook(argv: string[], stdinText: string): string {
  const req = parseRunnerArgs(argv);
  if (!req) return "";
  const dialect = DIALECTS[req.agent];
  const silent = dialect?.silent ?? "";
  if (!dialect?.parse || !dialect.reply) return silent;
  let stdin: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stdinText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return silent;
    stdin = parsed as Record<string, unknown>;
  } catch {
    return silent;
  }
  const input = dialect.parse(stdin, req.agent);
  // The agent's matcher already narrowed the tools; this guards a hand-edited matcher.
  if (!input || (req.tools !== null && !req.tools.includes(input.tool))) return silent;
  const res = spawnSync(req.command, req.args, {
    input: JSON.stringify(input), encoding: "utf8", timeout: req.timeout * 1000, killSignal: "SIGKILL",
    windowsHide: true, maxBuffer: 1 << 20, stdio: ["pipe", "pipe", "ignore"],
  });
  if (res.error || res.status !== 0) return silent;
  const text = res.stdout.trim();
  return text === "" ? silent : dialect.reply(text, stdin);
}
