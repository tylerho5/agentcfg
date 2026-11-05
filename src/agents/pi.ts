import { setPath } from "../jsonedit.js";
import { NAME } from "../name.js";
import { FormatError, hashes, parseJson, type McpFileCodec, type Servers } from "./mcpserver.js";
import { envDir, type AgentDef, type Env } from "./registry.js";

export const pi = (env: Env): AgentDef => {
  const dir = envDir(env, "PI_CODING_AGENT_DIR", "~/.pi/agent");
  return {
    id: "pi",
    skillRoots: {
      user: [
        { path: "~/.agents/skills", kind: "family" },
        { path: `${dir}/skills`, kind: "specific" },
      ],
      project: [
        { path: ".agents/skills", kind: "family" },
        { path: ".pi/skills", kind: "specific" },
      ],
    },
    mcp: { user: `${dir}/mcp-adapter.json`, project: ".pi/mcp-adapter.json", format: "pi-adapter" },
    hideRepoCopy: { kind: "pi-settings-filter", file: ".pi/settings.json", key: "skills", match: "folder" },
    // A project entry with only "disabled" overrides that flag of the user-level server of the same name.
    mcpHide: { kind: "pi-mcp-disabled", file: ".pi/mcp-adapter.json" },
    manualOnly: { kind: "frontmatter", key: "disable-model-invocation", value: "true" },
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: true,
    hook: { kind: "pi-extension", guarded: true, file: `${dir}/extensions/${NAME}.js` },
  };
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Pi's mcp-adapter.json and generic .mcp.json share the {"mcpServers": {...}} shape.
export function readMcpJson(text: string | null): Servers {
  if (text === null || text.trim() === "") return {};
  const doc = parseJson(text);
  if (!isObject(doc)) throw new FormatError("not a JSON object");
  if (doc.mcpServers === undefined) return {};
  if (!isObject(doc.mcpServers)) throw new FormatError("mcpServers is not an object");
  return doc.mcpServers as Servers;
}

// A project entry with only "disabled" switches off the user-level server of the same name and keeps the rest.
const offStub = (def: unknown) => typeof def === "object" && def !== null && Object.keys(def).length === 1 && (def as { disabled?: unknown }).disabled === true;

export function editMcpJson(
  text: string | null, set: Servers, remove: string[], hidden?: { set: string[]; remove: string[] },
): string | null {
  let out = text !== null && text.trim() !== "" ? text : "{}\n";
  for (const n of remove) out = setPath(out, ["mcpServers", n], undefined);
  for (const [n, def] of Object.entries(set)) out = setPath(out, ["mcpServers", n], def);
  for (const n of hidden?.set ?? []) if (readMcpJson(out)[n] === undefined) out = setPath(out, ["mcpServers", n], { disabled: true });
  for (const n of hidden?.remove ?? []) if (offStub(readMcpJson(out)[n])) out = setPath(out, ["mcpServers", n], undefined);
  if (Object.keys(readMcpJson(out)).length === 0) out = setPath(out, ["mcpServers"], undefined);
  return Object.keys(JSON.parse(out) as object).length === 0 && text !== null ? null : out;
}

export const jsonMcpCodec: McpFileCodec = {
  view: (text, owned, _stamp, hidden) => {
    const current = hashes(readMcpJson(text));
    for (const n of hidden ?? []) if (offStub(readMcpJson(text)[n])) delete current[n];
    return { current, owned };
  },
  write: (text, w) => editMcpJson(text, Object.fromEntries(w.set.map((n) => [n, w.desired[n]!])), w.remove, w.hide),
};
