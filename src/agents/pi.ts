import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHome } from "../device.js";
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
    reload: "session",
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: true,
    trust: { kind: "pi-trust" },
    managedHooks: { dialect: "pi", path: `${dir}/extensions` },
    hook: { kind: "pi-extension", file: `${dir}/extensions/${NAME}.js` },
    nativeInstall: { kind: "pi-package", settings: `${dir}/settings.json` },
    instructions: {
      user: { dir, files: ["AGENTS.md", "CLAUDE.md", "AGENTS.override.md"] },
      project: ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md"],
    },
    pluginToggle: { kind: "pi-packages", user: `${dir}/settings.json`, checkout: ".pi/settings.json" },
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
  hidden: (text) => Object.entries(readMcpJson(text)).filter(([, def]) => offStub(def)).map(([n]) => n),
  write: (text, w) => editMcpJson(text, Object.fromEntries(w.set.map((n) => [n, w.desired[n]!])), [...w.remove, ...(w.strip ?? [])], w.hide),
};

// Project resources Pi loads only after the folder is trusted (docs/security.md, docs/trust-manager).
const TRUST_ENTRIES = ["settings.json", "mcp.json", "extensions", "skills", "prompts", "themes", "SYSTEM.md", "APPEND_SYSTEM.md"];

// Pi stores canonical directories: resolve symlinks where the path exists, as its own trust store does.
const canon = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const key = (p: string) => (process.platform === "win32" ? canon(p).toLowerCase() : canon(p));

export function hasTrustRequiringResources(dir: string): boolean {
  const configDir = join(dir, ".pi");
  if (TRUST_ENTRIES.some((e) => existsSync(join(configDir, e)))) return true;
  const userSkills = key(join(homedir(), ".agents", "skills"));
  for (let current = canon(dir); ; current = dirname(current)) {
    const agents = join(current, ".agents", "skills");
    if (key(agents) !== userSkills && existsSync(agents)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
  }
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
};

// The saved decision for the closest ancestor wins; otherwise defaultProjectTrust decides, and "ask" means no
// in print, JSON and RPC modes, which is how enplace's hooks run.
export function piTrust(dir: string, env: Env = process.env): boolean {
  const agentDir = expandHome(envDir(env, "PI_CODING_AGENT_DIR", "~/.pi/agent"));
  const store = readJson(join(agentDir, "trust.json"));
  if (typeof store === "object" && store !== null) {
    const saved = Object.entries(store as Record<string, unknown>)
      .filter((e): e is [string, boolean] => e[1] === true || e[1] === false)
      .map(([k, v]) => [key(k), v] as const);
    for (let current = canon(dir); ; current = dirname(current)) {
      const here = key(current);
      for (const [k, value] of saved) if (k === here) return value;
      const parent = dirname(current);
      if (parent === current) break;
    }
  }
  const settings = readJson(join(agentDir, "settings.json"));
  const fallback = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>).defaultProjectTrust : undefined;
  return fallback === "always";
}
