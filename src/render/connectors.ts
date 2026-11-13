import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "../agents/mcpserver.js";
import { envDir, type AgentDef, type Env } from "../agents/registry.js";
import { expandHome } from "../device.js";
import { editFile, type EditOptions } from "../fsedit.js";
import { setMember } from "../jsonedit.js";
import { NAME } from "../name.js";
import type { Change, NeedsYou, Unchanged } from "../output.js";
import type { External } from "../policy/types.js";
import type { State } from "../state.js";

const KEY = "disableClaudeAiConnectors";

export interface ConnectorsAction {
  kind: "connectors";
  file: string;
  disable: boolean;
}

type Step = "set" | "remove" | "release" | "hand" | "same";
function step(cur: unknown, disable: boolean, owned: boolean): Step {
  if (disable) return cur === true ? "same" : cur === undefined ? "set" : "hand";
  if (!owned) return "same";
  return cur === true ? "remove" : "release";
}
const valueIn = (text: string | null): unknown =>
  text === null || text.trim() === "" ? undefined : (parseJson(text) as Record<string, unknown> | null)?.[KEY];
const ownKey = (file: string) => `connectors:${file}`;

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export interface ConnectorsPlan {
  action?: ConnectorsAction;
  unchanged: Unchanged[];
}

export async function planConnectors(external: Record<string, Readonly<External>>, claudeAgents: AgentDef[], state: State, env: Env): Promise<ConnectorsPlan> {
  const out: ConnectorsPlan = { unchanged: [] };
  if (!claudeAgents.length) return out;
  const file = expandHome(join(envDir(env, "CLAUDE_CONFIG_DIR", "~/.claude"), "settings.json"));
  const disable = claudeAgents.some((a) => a.connectors === "off");
  const s = step(valueIn(await readOrNull(file)), disable, state.keys[ownKey(file)] === "1");
  if (s !== "same") out.action = { kind: "connectors", file, disable };
  else if (disable) out.unchanged.push({ items: [KEY], reason_code: "in_sync", reason: `${file} already disables claude.ai connectors` });
  if (disable) {
    for (const [id, e] of Object.entries(external)) {
      const connector = id.startsWith("connector:") || (/claude\.ai/i.test(e.owner ?? "") && e.provides.some((p) => p.startsWith("mcp:")));
      if (connector) out.unchanged.push({ items: e.provides.length ? [...e.provides] : [id], reason_code: "connectors_off", reason: `${id} is a claude.ai connector; [agents.claude] connectors = "off" keeps it off` });
    }
  }
  return out;
}

export async function applyConnectors(a: ConnectorsAction, state: State, opts: EditOptions = {}): Promise<{ changed: Change[]; needsYou: NeedsYou[] }> {
  const owned = state.keys[ownKey(a.file)] === "1";
  let s = "same" as Step;
  await editFile(a.file, (cur) => {
    s = step(valueIn(cur), a.disable, owned);
    if (s === "set") return cur === null || cur.trim() === "" ? `{\n  "${KEY}": true\n}\n` : setMember(cur, KEY, true);
    if (s === "remove") return setMember(cur!, KEY, undefined);
    return undefined;
  }, opts);
  if (s === "set") state.keys[ownKey(a.file)] = "1";
  if (s === "remove" || s === "release") delete state.keys[ownKey(a.file)];
  const changed: Change[] = s === "set" || s === "remove"
    ? [{ operation: a.disable ? "connectors_off" : "connectors_on", item: KEY, summary: `${a.disable ? "Set" : "Removed"} ${KEY} in ${a.file}` }]
    : [];
  const needsYou: NeedsYou[] = s === "hand"
    ? [{ reason_code: "managed_field_changed", action: `${a.file}:${KEY} changed outside ${NAME}. Choose which value to keep, then sync again.` }]
    : [];
  return { changed, needsYou };
}
