import { join } from "node:path";
import { readClaudeMcp } from "./agents/claude.js";
import { codexRegionStamp, outsideRegion, readCodexMcp } from "./agents/codex.js";
import type { Hashes, Servers } from "./agents/mcpserver.js";
import { ANTIGRAVITY_OAUTH, CLAUDE_OAUTH, CODEX_OAUTH, PI_OAUTH, type OAuthSpec } from "./agents/oauth.js";
import { readMcpJson } from "./agents/pi.js";
import { envDir, type AgentDef, type Env } from "./agents/registry.js";
import { expandHome, type Checkout } from "./device.js";
import type { State } from "./state.js";

export type FileKind = "json" | "codex";
export type McpKind = FileKind | "claude";

export interface McpFormat {
  kind: McpKind;
  project: "worktree" | "checkout";
  keyPath: (project: string | null) => string[];
  read: (text: string, project: string | null) => Servers | null;
  restamp?: (text: string, owned: string[]) => string | undefined;
  fixed?: (text: string) => string[];
  // how the format spells oauth; a format without one gets the url alone and finds OAuth itself
  oauth?: OAuthSpec;
}

const json: McpFormat = { kind: "json", project: "worktree", keyPath: () => ["mcpServers"], read: (t) => readMcpJson(t) };

export const MCP_FORMATS: Record<string, McpFormat> = {
  "pi-adapter": { ...json, oauth: PI_OAUTH },
  "mcp-json": json,
  "antigravity-json": { ...json, oauth: ANTIGRAVITY_OAUTH },
  "codex-toml": {
    kind: "codex", project: "checkout", keyPath: () => ["mcp_servers"], read: (t) => readCodexMcp(t), restamp: codexRegionStamp, fixed: outsideRegion,
    oauth: CODEX_OAUTH,
  },
  claude: {
    kind: "claude",
    project: "checkout",
    keyPath: (p) => (p === null ? ["mcpServers"] : ["projects", p, "mcpServers"]),
    read: (t, p) => readClaudeMcp(t, p),
    oauth: CLAUDE_OAUTH,
  },
};

export const mcpLocation = (kind: McpKind, path: string | null): string =>
  kind === "claude" ? (path === null ? "claude:user" : `claude:local:${path}`) : `${kind}:${path}`;

const ownedPrefix = (loc: string) => `mcp:${loc}#`;
export const stampKey = (loc: string) => `mcpstamp:${loc}`;

export function ownedAt(state: State, loc: string): Hashes {
  const p = ownedPrefix(loc);
  return Object.fromEntries(Object.entries(state.hashes).filter(([k]) => k.startsWith(p)).map(([k, v]) => [k.slice(p.length), v]));
}

export function setOwned(state: State, loc: string, own: Hashes): void {
  for (const k of Object.keys(state.hashes)) if (k.startsWith(ownedPrefix(loc))) delete state.hashes[k];
  for (const [n, h] of Object.entries(own)) state.hashes[ownedPrefix(loc) + n] = h;
}

export const ownedLocations = (state: State): string[] =>
  [...new Set(Object.keys(state.hashes).filter((k) => k.startsWith("mcp:")).map((k) => k.slice(4, k.lastIndexOf("#"))))];

// Per-checkout "off" stubs for servers defined at user scope, tracked per location.
const hideKey = (loc: string) => `mcphide:${loc}`;

export function hiddenAt(state: State, loc: string): string[] {
  try {
    const v = JSON.parse(state.keys[hideKey(loc)] ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function setHidden(state: State, loc: string, names: string[]): void {
  if (names.length) state.keys[hideKey(loc)] = JSON.stringify([...new Set(names)].sort());
  else delete state.keys[hideKey(loc)];
}

// A native entry agentcfg removed and could not put back. Capture must not read the absence as the user's
// removal, and the next render retries the write.
const pendingPrefix = (loc: string) => `mcppending:${loc}:`;

export function pendingAddAt(state: State, loc: string): string[] {
  const p = pendingPrefix(loc);
  return Object.keys(state.keys).filter((k) => k.startsWith(p)).map((k) => k.slice(p.length)).sort();
}

export function setPendingAdd(state: State, loc: string, names: string[]): void {
  const p = pendingPrefix(loc);
  for (const k of Object.keys(state.keys)) if (k.startsWith(p)) delete state.keys[k];
  for (const n of names) state.keys[p + n] = "1";
}

// A server the agent itself removed on this device. Render leaves it off here; the policy stays as it was.
const removedPrefix = (loc: string) => `mcpremoved:${loc}:`;

export function removedAt(state: State, loc: string): string[] {
  const p = removedPrefix(loc);
  return Object.keys(state.keys).filter((k) => k.startsWith(p)).map((k) => k.slice(p.length)).sort();
}

export function setRemoved(state: State, loc: string, names: string[]): void {
  const p = removedPrefix(loc);
  for (const k of Object.keys(state.keys)) if (k.startsWith(p)) delete state.keys[k];
  for (const n of names) state.keys[p + n] = "1";
}

// Drops the removal records for these servers, at locations of these MCP kinds (every kind when omitted).
export function clearRemoved(state: State, names: string[], kinds?: string[]): void {
  for (const k of Object.keys(state.keys)) {
    if (!k.startsWith("mcpremoved:")) continue;
    const rest = k.slice("mcpremoved:".length);
    const name = rest.slice(rest.lastIndexOf(":") + 1);
    if (names.includes(name) && (!kinds || kinds.includes(rest.split(":")[0]!))) delete state.keys[k];
  }
}

export const hiddenLocations = (state: State): string[] =>
  [...new Set(Object.keys(state.keys).filter((k) => k.startsWith("mcphide:")).map((k) => k.slice("mcphide:".length)))];

export interface Surface {
  agent: string;
  scope: string;
  repo: string | null;
  checkout: Checkout | null;
  base: string | null;
  project: string | null;
  file: string;
  keyPath: string[];
  location: string;
  format: McpFormat;
}

export const claudeConfigFile = (def: AgentDef, env: Env) =>
  expandHome(def.mcp.user ?? `${envDir(env, "CLAUDE_CONFIG_DIR", "~")}/.claude.json`);

export function surfaces(registry: Record<string, AgentDef>, agents: string[], checkouts: Checkout[], env: Env = process.env): Surface[] {
  const out: Surface[] = [];
  const locations = () => new Set(out.map((s) => s.location));
  for (const agent of agents) {
    const def = registry[agent];
    const fmt = def && MCP_FORMATS[def.mcp.format];
    if (!def || !fmt) continue;
    const row = (co: Checkout | null, base: string | null, file: string, project: string | null) => out.push({
      agent, scope: co ? `repo:${co.identity ?? co.path}` : "user", repo: co?.identity ?? null, checkout: co, base, project, file,
      keyPath: fmt.keyPath(project), location: mcpLocation(fmt.kind, fmt.kind === "claude" ? project : file), format: fmt,
    });
    if (fmt.kind === "claude") {
      const file = claudeConfigFile(def, env);
      row(null, null, file, null);
      for (const co of checkouts) row(co, null, file, co.path);
      continue;
    }
    if (def.mcp.user) row(null, null, expandHome(def.mcp.user), null);
    if (!def.mcp.project) continue;
    for (const co of checkouts) {
      for (const b of fmt.project === "checkout" ? [co.path] : co.worktrees) row(co, b, join(b, def.mcp.project), null);
    }
  }
  // C8: Claude's project `.mcp.json` is a native surface too. Only when no other agent reads the same file,
  // so the row does not change which agent a captured entry is attributed to.
  const claude = registry["claude"];
  const project = MCP_FORMATS["mcp-json"];
  if (claude && project && agents.includes("claude")) {
    const seen = locations();
    for (const co of checkouts) {
      for (const wt of co.worktrees) {
        const file = join(wt, ".mcp.json");
        const location = mcpLocation("json", file);
        if (seen.has(location)) continue;
        seen.add(location);
        out.push({
          agent: "claude", scope: `repo:${co.identity ?? co.path}`, repo: co.identity, checkout: co, base: wt, project: null,
          file, keyPath: project.keyPath(null), location, format: project,
        });
      }
    }
  }
  return out.sort((a, b) => a.location.localeCompare(b.location) || a.agent.localeCompare(b.agent));
}
