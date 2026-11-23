import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";

export type NativeServer = Record<string, unknown>;
export type Servers = Record<string, NativeServer>;
export type Hashes = Record<string, string>;

export const canon = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
};
const isEmpty = (v: unknown) => (Array.isArray(v) ? v.length === 0 : typeof v === "object" && v !== null && Object.keys(v).length === 0);

// ~ and the home path name the same file, so they hash the same: capture stores ~ as {home}, render writes the home path.
const tilde = (v: unknown, home: string): unknown => {
  if (typeof v !== "string") return v;
  if (/^~([\\/]|$)/.test(v)) return home + v.slice(1);
  const eq = v.indexOf("=");
  return eq > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v.slice(0, eq + 1) + (tilde(v.slice(eq + 1), home) as string) : v;
};

export function normalizeServer(s: NativeServer): NativeServer {
  const o = { ...s };
  const home = homedir();
  o.command = tilde(o.command, home);
  if (o.command === undefined) delete o.command;
  if (Array.isArray(o.args)) o.args = o.args.map((a) => tilde(a, home));
  if (o.type === "stdio") delete o.type;
  for (const k of ["args", "env"]) if (isEmpty(o[k])) delete o[k];
  return canon(o) as NativeServer;
}

export const mapStrings = (v: unknown, f: (s: string) => string): unknown => {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
};

export const serverHash = (s: NativeServer) => createHash("sha256").update(JSON.stringify(normalizeServer(s))).digest("hex");
export const hashes = (servers: Servers): Hashes => Object.fromEntries(Object.entries(servers).map(([n, s]) => [n, serverHash(s)]));

export interface McpView {
  current: Hashes;
  owned: Hashes;
  fixed?: string[];
  edited?: boolean;
  // names inside the block agentcfg writes
  region?: string[];
}

export interface McpWrite {
  desired: Servers;
  set: string[];
  remove: string[];
  own: Hashes;
  // per-checkout "off" stubs for servers defined at user scope
  hide?: { set: string[]; remove: string[] };
  // entries inside the block that agentcfg no longer owns: kept in the file, outside the block
  release?: string[];
  // entries agentcfg did not write that the policy turns off here: removed wherever they sit in the file
  strip?: string[];
}

// One native file format. view() reads what is there; write() returns the new text (undefined keeps, null deletes).
// A codec with stamp() owns a block: edited = the block differs from the stamp of what agentcfg last wrote.
// fixed: names present outside that block, which write() cannot set or remove.
export interface McpFileCodec {
  view(text: string | null, owned: Hashes, stamp?: string, hidden?: string[]): McpView;
  write(text: string | null, w: McpWrite): string | null | undefined;
  // names the file currently holds as per-checkout "off" entries
  hidden(text: string | null): string[];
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
