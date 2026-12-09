// The hook runner loads this file on every tool call, so it imports nothing.

export type CanonicalEvent = "after_tool";

// What a hook script reads on stdin.
export interface Canonical {
  event: CanonicalEvent;
  agent: string;
  session: string | null;
  // the class (shell, mcp) when the agent's tool is one, else the agent's own tool name
  tool: string;
  tool_name: string;
  command?: string;
  // null when the agent does not say
  failed: boolean | null;
  output: string;
}

export const OUTPUT_LIMIT = 8 * 1024;
export const HOOK_PREFIX = "agentcfg-hook-";

// Where an agent keeps its hooks and how an entry is written there.
export type Layout = "hooks-object" | "named-members" | "extension";

export interface Dialect {
  id: string;
  layout: Layout;
  // the agent's event names for each canonical event
  events: Record<CanonicalEvent, string[]>;
  shellTools: string[];
  // regex source for the agent's MCP tool names, null when the agent names none
  mcp: string | null;
  // Command-run layouts only: stdin to canonical, and the stdout that shows text to the model.
  parse?: (stdin: Record<string, unknown>, agent: string) => Canonical | null;
  reply?: (text: string, stdin: Record<string, unknown>) => string;
  // stdout when there is nothing to show
  silent?: string;
  // The shell the agent hands a hook's command to on Windows, when it is PowerShell rather than cmd or sh.
  windowsShell?: "powershell";
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

export const truncate = (s: string): string => {
  const bytes = Buffer.from(s);
  return bytes.length > OUTPUT_LIMIT ? bytes.subarray(0, OUTPUT_LIMIT).toString() : s;
};

export function toolClass(d: Pick<Dialect, "shellTools" | "mcp">, name: string): string {
  if (d.shellTools.includes(name)) return "shell";
  return d.mcp !== null && new RegExp(`^(?:${d.mcp})$`).test(name) ? "mcp" : name;
}

// Claude's Bash tool_response is an object with stdout and stderr; other tools return text or content blocks.
function claudeOutput(v: unknown): string {
  if (typeof v === "string") return v;
  const o = obj(v);
  const text = [str(o.stdout), str(o.stderr)].filter((s): s is string => !!s).join("\n");
  return text || (v === undefined ? "" : JSON.stringify(v));
}

const additionalContext = (text: string, stdin: Obj) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: str(stdin.hook_event_name) ?? "PostToolUse", additionalContext: text } });

function toolStdin(d: Dialect, agent: string, stdin: Obj, f: { output: string; failed: boolean | null }): Canonical | null {
  const name = str(stdin.tool_name);
  if (name === null) return null;
  const tool = toolClass(d, name);
  const command = str(obj(stdin.tool_input).command);
  return {
    event: "after_tool", agent, session: str(stdin.session_id), tool, tool_name: name,
    ...(tool === "shell" && command !== null ? { command } : {}),
    failed: f.failed, output: truncate(f.output),
  };
}

const claude: Dialect = {
  id: "claude",
  layout: "hooks-object",
  events: { after_tool: ["PostToolUse", "PostToolUseFailure"] },
  shellTools: ["Bash", "PowerShell"],
  mcp: "mcp__.*",
  parse: (stdin, agent) => {
    const failed = stdin.hook_event_name === "PostToolUseFailure";
    return toolStdin(claude, agent, stdin, { failed, output: failed ? (str(stdin.error) ?? "") : claudeOutput(stdin.tool_response) });
  },
  reply: additionalContext,
  silent: "",
};

const codex: Dialect = {
  id: "codex",
  layout: "hooks-object",
  events: { after_tool: ["PostToolUse"] },
  shellTools: ["Bash"],
  mcp: "mcp__.*",
  parse: (stdin, agent) => toolStdin(codex, agent, stdin, { failed: null, output: claudeOutput(stdin.tool_response) }),
  reply: additionalContext,
  silent: "",
  windowsShell: "powershell",
};

const EXIT = /^Command exited with code (\d+)/m;

const antigravity: Dialect = {
  id: "antigravity",
  layout: "named-members",
  events: { after_tool: ["PostToolUse"] },
  shellTools: ["run_command"],
  mcp: null,
  parse: (stdin, agent) => {
    const call = obj(stdin.toolCall);
    const name = str(call.name);
    if (name === null) return null;
    const tool = toolClass(antigravity, name);
    const command = str(obj(call.args).CommandLine);
    const result = str(stdin.result) ?? "";
    const code = EXIT.exec(result)?.[1];
    const failed = !!str(stdin.error) || (code !== undefined && Number(code) !== 0);
    return {
      event: "after_tool", agent, session: str(stdin.conversationId), tool, tool_name: name,
      ...(tool === "shell" && command !== null ? { command } : {}),
      failed, output: truncate(result || (str(stdin.error) ?? "")),
    };
  },
  // The hook can only replace the result, so the model's own output stays in front of the notice.
  reply: (text, stdin) => JSON.stringify({ overwriteResult: `${str(stdin.result) === null ? "" : `${str(stdin.result)}\n\n`}${text}` }),
  silent: "{}",
};

// Pi has no command protocol: its extension builds the canonical input in process.
const pi: Dialect = {
  id: "pi",
  layout: "extension",
  events: { after_tool: ["tool_result"] },
  shellTools: ["bash"],
  mcp: null,
};

export const DIALECTS: Record<string, Dialect> = { claude, codex, antigravity, pi };
