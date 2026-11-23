import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { HookShapeError, SESSION_EVENT } from "./claude.js";
import { emptyStep, guardedCommand, type Launch, type Step } from "./launch.js";

// agy waits for its hooks; the hook only spawns a detached sync, so this bounds a stalled node start.
const TIMEOUT_S = 5;

// Antigravity's hooks.json maps a hook name to its events; SessionStart holds handlers directly, with no matcher group.
export const antigravityEntry = (l: Launch, platform: NodeJS.Platform = process.platform) => ({
  [SESSION_EVENT]: [{ type: "command", command: guardedCommand(l, ["hook", "antigravity"], platform), timeout: TIMEOUT_S }],
});

export function editAntigravityHooks(text: string | null, desired: unknown): string | undefined {
  const base = text !== null && text.trim() !== "" ? text : "{}\n";
  const doc = JSON.parse(base) as unknown;
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new HookShapeError("not a JSON object");
  if (JSON.stringify((doc as Record<string, unknown>)[NAME]) === JSON.stringify(desired)) return undefined;
  return setPath(base, [NAME], desired);
}

export async function installAntigravityHook(file: string, l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  try {
    if (await editFile(file, (current) => editAntigravityHooks(current, antigravityEntry(l, platform)))) {
      step.changed.push({ operation: "hook", item: `antigravity:${SESSION_EVENT}`, summary: `Added the ${NAME} ${SESSION_EVENT} hook to ${file}` });
    }
  } catch (e) {
    if (!(e instanceof HookShapeError || e instanceof SyntaxError || e instanceof TrackedPathError || e instanceof TrackedCheckError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
    const why = e instanceof TrackedPathError ? "it is tracked by git" : (e as Error).message;
    step.needsYou.push({ reason_code: "agent_hook_failed", agent: "antigravity", action: `Could not add the ${SESSION_EVENT} hook to ${file} (${why}); fix the file, then run ${NAME} install-device again.` });
  }
  return step;
}

// agy runs a hook in the folder holding hooks.json and passes the session's folder as `cwd` in a JSON object on stdin.
export function sessionCwd(input: string): string | undefined {
  try {
    const cwd = (JSON.parse(input) as { cwd?: unknown } | null)?.cwd;
    return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
  } catch {
    return undefined;
  }
}

export function readStdin(limitMs = 1000, stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  return new Promise((done) => {
    if (stdin.isTTY) return done("");
    let text = "";
    const finish = () => {
      clearTimeout(timer);
      stdin.pause();
      done(text);
    };
    const timer = setTimeout(finish, limitMs);
    stdin.setEncoding("utf8");
    stdin.on("data", (c: string) => { text += c; });
    stdin.on("end", finish);
    stdin.on("error", finish);
  });
}
