import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { NAME } from "../name.js";
import { FormatError, hashes, parseTomlText, type McpFileCodec, type Servers } from "./mcpserver.js";
import { envDir, type AgentDef, type Env } from "./registry.js";

export const codex = (env: Env): AgentDef => {
  const dir = envDir(env, "CODEX_HOME", "~/.codex");
  return {
    id: "codex",
    skillRoots: {
      user: [
        { path: "~/.agents/skills", kind: "family" },
        { path: `${dir}/skills`, kind: "specific" },
      ],
      project: [{ path: ".agents/skills", kind: "family" }],
    },
    mcp: { user: `${dir}/config.toml`, project: ".codex/config.toml", format: "codex-toml" },
    hideRepoCopy: { kind: "codex-skills-config", file: `${dir}/config.toml`, key: "skills.config", match: "skill-md-path" },
    // A trusted project's [mcp_servers.<name>] merges over the user entry; enabled = false switches it off there.
    mcpHide: { kind: "codex-mcp-enabled", file: ".codex/config.toml" },
    manualOnly: { kind: "yaml", file: "agents/openai.yaml", key: "policy.allow_implicit_invocation", value: "false" },
    loadsSkillsBeforeSessionHook: true,
    requiresProjectTrust: false,
    hook: { kind: "codex-hook", file: `${dir}/hooks.json` },
  };
};

const BEGIN = `# ${NAME} managed region begin`;
const END = `# ${NAME} managed region end`;
const PART = new RegExp(`^# ${NAME} part: (.+?)\\s*$`);
const line = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*(\\r?\\n|$)`, "gm");

export class CodexRegionError extends Error {}

interface Region {
  start: number;
  end: number;
  eol: string;
  parts: [string, string][];
}

function findRegion(text: string): Region | null {
  const begins = [...text.matchAll(line(BEGIN))];
  const ends = [...text.matchAll(line(END))];
  if (begins.length !== ends.length || begins.length > 1) throw new CodexRegionError(`malformed ${NAME} region in codex config`);
  const b = begins[0];
  const e = ends[0];
  if (!b || !e) return null;
  if (e.index! < b.index!) throw new CodexRegionError(`malformed ${NAME} region in codex config`);
  const parts: [string, string][] = [];
  for (const l of text.slice(b.index! + b[0].length, e.index).split(/\r?\n/)) {
    const m = PART.exec(l);
    if (m) parts.push([m[1]!, ""]);
    else if (parts.length) parts[parts.length - 1]![1] += `${l}\n`;
    else if (l.trim() !== "") throw new CodexRegionError(`${NAME} region in codex config has lines outside any part`);
  }
  return {
    start: b.index!,
    end: e.index! + e[0].length,
    eol: b[1] || "\n",
    parts: parts.map(([n, body]) => [n, body.replace(/\n+$/, "")]),
  };
}

export const readCodexRegion = (text: string): Record<string, string> =>
  Object.fromEntries(findRegion(text)?.parts ?? []);

export const codexPartHash = (body: string): string => createHash("sha256").update(body.replace(/\s+$/, "")).digest("hex");

export function replaceCodexPart(text: string, part: string, body: string): string {
  const region = findRegion(text);
  const parts = new Map(region?.parts ?? []);
  const trimmed = body.replace(/\s+$/, "");
  if (trimmed === "") parts.delete(part);
  else parts.set(part, trimmed);
  let next: string;
  if (parts.size === 0) {
    next = region ? text.slice(0, region.start) + text.slice(region.end) : text;
  } else {
    const eol = region?.eol ?? (text.includes("\r\n") ? "\r\n" : "\n");
    const block =
      `${BEGIN}${eol}` +
      [...parts].map(([n, b]) => `# ${NAME} part: ${n}${eol}${b.split("\n").join(eol)}${eol}`).join("") +
      `${END}${eol}`;
    if (region) next = text.slice(0, region.start) + block + text.slice(region.end);
    else next = text + (text !== "" && !text.endsWith("\n") ? eol : "") + block;
  }
  if (next === text) return text;
  try {
    parseTomlText(next);
  } catch (e) {
    throw new FormatError(`codex config would be ${(e as Error).message}`);
  }
  return next;
}

export const SKILLS_PART = "skills-config";

export const skillsConfigBody = (skillMdPaths: string[]): string =>
  [...new Set(skillMdPaths)].sort().map((p) => `[[skills.config]]\npath = ${JSON.stringify(p)}\nenabled = false`).join("\n\n");

type SkillsConfig = { skills?: { config?: { path?: unknown; enabled?: unknown }[] } };
const disabledPaths = (text: string): string[] =>
  ((parseTomlText(text) as SkillsConfig).skills?.config ?? [])
    .filter((c) => c.enabled === false && typeof c.path === "string").map((c) => c.path as string);

// [[skills.config]] enabled = false entries written by hand, outside the managed region.
export function disabledOutsideRegion(text: string): string[] {
  const part = readCodexRegion(text)[SKILLS_PART];
  const mine = new Set(part ? disabledPaths(part) : []);
  return disabledPaths(text).filter((p) => !mine.has(p));
}

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const tomlValue = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  if (typeof v === "object" && v !== null) return `{ ${Object.entries(v).map(([k, x]) => `${tomlKey(k)} = ${tomlValue(x)}`).join(", ")} }`;
  return typeof v === "string" ? JSON.stringify(v) : String(v);
};

export const mcpServersBody = (servers: Servers): string =>
  Object.keys(servers).sort().map((n) =>
    [`[mcp_servers.${tomlKey(n)}]`, ...Object.entries(servers[n]!).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`)].join("\n"),
  ).join("\n\n");

export const readCodexMcp = (text: string): Servers =>
  ((parseTomlText(text) as { mcp_servers?: Servers }).mcp_servers ?? {});

export function codexTrusted(configText: string, project: string): boolean {
  try {
    const t = parseToml(configText) as { projects?: Record<string, { trust_level?: unknown }> };
    return t.projects?.[project]?.trust_level === "trusted";
  } catch {
    return false;
  }
}

const MCP_PART = "mcp";
const MCP_DISABLED_PART = "mcp-disabled";

// Per-checkout off switch for a server defined at user scope: a trusted project's table merges over it.
export const disabledServersBody = (names: string[]): string =>
  [...new Set(names)].sort().map((n) => `[mcp_servers.${tomlKey(n)}]\nenabled = false`).join("\n\n");

export const readDisabledPart = (text: string): string[] => {
  const part = readCodexRegion(text)[MCP_DISABLED_PART];
  return part === undefined ? [] : Object.keys(readCodexMcp(part));
};

export const outsideRegion = (text: string): string[] => {
  const part = readCodexRegion(text)[MCP_PART];
  const mine = part ? readCodexMcp(part) : {};
  return Object.keys(readCodexMcp(text)).filter((n) => !(n in mine));
};

// Stamp for a region whose every table is owned (adopted by capture), so render may rewrite it.
export function codexRegionStamp(text: string, owned: string[]): string | undefined {
  const part = readCodexRegion(text)[MCP_PART];
  if (part === undefined || !Object.keys(readCodexMcp(part)).every((n) => owned.includes(n))) return undefined;
  return codexPartHash(part);
}

export const codexMcpCodec: McpFileCodec = {
  blockOnHand: true,
  view(text, owned, stamp, hidden = []) {
    const raw = text ?? "";
    const part = readCodexRegion(raw)[MCP_PART];
    const current = hashes(readCodexMcp(raw));
    for (const n of hidden) delete current[n];
    const off = new Set(readDisabledPart(raw));
    return {
      current,
      owned,
      fixed: outsideRegion(raw).filter((n) => !off.has(n)),
      edited: part !== undefined && codexPartHash(part) !== stamp,
    };
  },
  stamp(text) {
    const part = text === null ? undefined : readCodexRegion(text)[MCP_PART];
    return part === undefined ? undefined : codexPartHash(part);
  },
  write(text, w) {
    const raw = text ?? "";
    const off = new Set(readDisabledPart(raw));
    for (const n of w.hide?.remove ?? []) off.delete(n);
    for (const n of w.hide?.set ?? []) off.add(n);
    const outside = outsideRegion(raw).filter((n) => !off.has(n));
    // Write only what this run sets or what the region already holds: an owned server the user removed
    // elsewhere (an adopted table outside the region) must not be resurrected by a rebuild of the region.
    const inRegion = new Set(Object.keys(readCodexMcp(readCodexRegion(raw)[MCP_PART] ?? "")));
    const mine = Object.fromEntries(Object.keys(w.own)
      .filter((n) => w.desired[n] && !outside.includes(n) && (w.set.includes(n) || inRegion.has(n)))
      .map((n) => [n, w.desired[n]!]));
    const withMcp = replaceCodexPart(raw, MCP_PART, mcpServersBody(mine));
    const next = replaceCodexPart(withMcp, MCP_DISABLED_PART, disabledServersBody([...off]));
    return next.trim() === "" && text !== null ? null : next;
  },
};
