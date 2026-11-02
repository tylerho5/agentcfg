import { NAME } from "../name.js";
import type { State } from "../state.js";
import { installSessionHook, SESSION_EVENT } from "./claude.js";
import type { Launch, Step } from "./launch.js";

// Codex reads $CODEX_HOME/hooks.json in Claude's shape and skips a hook until the user trusts it.
export async function installCodexHook(file: string, l: Launch, state: State, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = await installSessionHook("codex", file, l, state, platform);
  if (step.changed.length) {
    step.needsYou.push({
      reason_code: "codex_hook_trust", agent: "codex",
      action: `Codex runs a new hook only after you trust it; start Codex once and approve the ${NAME} ${SESSION_EVENT} hook in ${file}.`,
    });
  }
  return step;
}
