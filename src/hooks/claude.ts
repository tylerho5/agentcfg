import { createHash } from "node:crypto";
import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { saveState, type State } from "../state.js";
import { emptyStep, guardedCommand, type Launch, type Step } from "./launch.js";

export const SESSION_EVENT = "SessionStart";
export const HOOK_TIMEOUT_S = 2;

interface Handler {
  type?: string;
  command?: string;
  async?: boolean;
  timeout?: number;
}

interface Group {
  matcher?: string;
  hooks?: Handler[];
}

export const sessionEntry = (agent: string, l: Launch, platform: NodeJS.Platform = process.platform): Group => ({
  matcher: "startup",
  hooks: [{ type: "command", command: guardedCommand(l, ["hook", agent], platform), async: true, timeout: HOOK_TIMEOUT_S }],
});

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const ownKey = (file: string) => `hook:${file}`;
const OURS = (agent: string) => new RegExp(`[\\\\/]cli\\.js"? hook ${agent}$`);

export class HookShapeError extends Error {}

// Replaces only agentcfg's SessionStart group: the one whose hash it recorded, or whose command runs `<cli.js> hook <agent>`
// (direct or through the import guard).
export function editSessionHooks(text: string | null, agent: string, desired: Group, ownedHash?: string): string | undefined {
  const base = text !== null && text.trim() !== "" ? text : "{}\n";
  const doc = JSON.parse(base) as { hooks?: Record<string, unknown> };
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new HookShapeError("not a JSON object");
  const hooks = doc.hooks ?? {};
  if (typeof hooks !== "object" || Array.isArray(hooks)) throw new HookShapeError("hooks is not an object");
  const groups = (hooks as Record<string, unknown>)[SESSION_EVENT] ?? [];
  if (!Array.isArray(groups)) throw new HookShapeError(`hooks.${SESSION_EVENT} is not an array`);
  const ours = (g: Group) =>
    hash(g) === ownedHash || hash(g) === hash(desired) || (g.hooks ?? []).some((h) => typeof h?.command === "string" && OURS(agent).test(h.command));
  const mine = (groups as Group[]).filter(ours);
  if (mine.length === 1 && hash(mine[0]) === hash(desired)) return undefined;
  const next = [...(groups as Group[]).filter((g) => !ours(g)), desired];
  return setPath(base, ["hooks", SESSION_EVENT], next);
}

export async function installSessionHook(agent: string, file: string, l: Launch, state: State, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  const desired = sessionEntry(agent, l, platform);
  try {
    const wrote = await editFile(file, (current) => editSessionHooks(current, agent, desired, state.keys[ownKey(file)]));
    if (state.keys[ownKey(file)] !== hash(desired)) {
      state.keys[ownKey(file)] = hash(desired);
      const blocked = saveState(state);
      if (blocked) step.needsYou.push(blocked);
    }
    if (wrote) step.changed.push({ operation: "hook", item: `${agent}:${SESSION_EVENT}`, summary: `Added the ${NAME} ${SESSION_EVENT} hook to ${file}` });
  } catch (e) {
    if (!(e instanceof HookShapeError || e instanceof SyntaxError || e instanceof TrackedPathError || e instanceof TrackedCheckError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
    const why = e instanceof TrackedPathError ? "it is tracked by git" : (e as Error).message;
    step.needsYou.push({ reason_code: "agent_hook_failed", agent, action: `Could not add the ${SESSION_EVENT} hook to ${file} (${why}); fix the file, then run ${NAME} install-device again.` });
  }
  return step;
}
