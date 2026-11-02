import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";

export type NativeServer = Record<string, unknown>;
export type Servers = Record<string, NativeServer>;
export type Hashes = Record<string, string>;

const canon = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
};
const isEmpty = (v: unknown) => (Array.isArray(v) ? v.length === 0 : typeof v === "object" && v !== null && Object.keys(v).length === 0);

export function normalizeServer(s: NativeServer): NativeServer {
  const o = { ...s };
  if (o.type === "stdio") delete o.type;
  for (const k of ["args", "env"]) if (isEmpty(o[k])) delete o[k];
  return canon(o) as NativeServer;
}

export const serverHash = (s: NativeServer) => createHash("sha256").update(JSON.stringify(normalizeServer(s))).digest("hex");
export const hashes = (servers: Servers): Hashes => Object.fromEntries(Object.entries(servers).map(([n, s]) => [n, serverHash(s)]));

export interface McpView {
  current: Hashes;
  owned: Hashes;
  fixed?: string[];
  edited?: boolean;
}

export interface McpWrite {
  desired: Servers;
  set: string[];
  remove: string[];
  own: Hashes;
}

// One native file format. view() reads what is there; write() returns the new text (undefined keeps, null deletes).
// A codec with stamp() owns a block: edited = the block differs from the stamp of what agentcfg last wrote.
// fixed: names present outside that block, which write() cannot set or remove.
export interface McpFileCodec {
  view(text: string | null, owned: Hashes, stamp?: string): McpView;
  write(text: string | null, w: McpWrite): string | null | undefined;
  stamp?(text: string | null): string | undefined;
  blockOnHand?: boolean;
}

// Parser messages quote the offending text, which may hold a secret; this keeps only the line number.
export class FormatError extends Error {}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    const line = /line (\d+)/.exec((e as Error).message)?.[1];
    throw new FormatError(`not valid JSON${line ? ` (line ${line})` : ""}`);
  }
}

export function parseTomlText(text: string): Record<string, unknown> {
  try {
    return parseToml(text);
  } catch (e) {
    const line = (e as { line?: unknown }).line;
    throw new FormatError(`not valid TOML${typeof line === "number" ? ` (line ${line})` : ""}`);
  }
}

export const safeMessage = (e: unknown): string => {
  if (e instanceof FormatError) return e.message;
  const code = (e as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : "unexpected error";
};
