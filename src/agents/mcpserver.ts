import { createHash } from "node:crypto";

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
}

export interface McpWrite {
  desired: Servers;
  set: string[];
  remove: string[];
  own: Hashes;
}

// One native file format. view() reads what is there; write() returns the new text (undefined keeps, null deletes).
export interface McpFileCodec {
  view(text: string | null, owned: Hashes): McpView;
  write(text: string | null, w: McpWrite): string | null | undefined;
  blockOnHand?: boolean;
}
