import type { OAuthDef } from "../policy/types.js";
import type { NativeServer } from "./mcpserver.js";

type Kind = "string" | "port" | "words" | "list" | "portUrl" | "secret";
interface Slot {
  at: [string] | [string, string];
  kind: Kind;
}

// How one agent spells OAuth in its native entry. The first slot of a field is the one capture reads it from;
// a field with no slot is not rendered (Claude takes client_secret only on the command line).
export interface OAuthSpec {
  marker?: [string, string];
  fields: { [K in keyof OAuthDef]-?: Slot[] };
}

const one = (at: Slot["at"], kind: Kind): Slot[] => [{ at, kind }];

export const CLAUDE_OAUTH: OAuthSpec = {
  fields: {
    client_id: one(["oauth", "clientId"], "string"),
    callback_port: one(["oauth", "callbackPort"], "port"),
    scopes: one(["oauth", "scopes"], "words"),
    client_secret: [],
  },
};

export const PI_OAUTH: OAuthSpec = {
  marker: ["auth", "oauth"],
  fields: {
    client_id: one(["oauth", "clientId"], "string"),
    callback_port: one(["oauth", "redirectUri"], "portUrl"),
    scopes: one(["oauth", "scope"], "words"),
    client_secret: one(["oauth", "clientSecret"], "secret"),
  },
};

// callback_url keeps the provider's registered localhost URI; Codex would otherwise call back on 127.0.0.1.
export const CODEX_OAUTH: OAuthSpec = {
  fields: {
    client_id: one(["oauth", "client_id"], "string"),
    callback_port: [{ at: ["oauth", "callback_port"], kind: "port" }, { at: ["oauth", "callback_url"], kind: "portUrl" }],
    scopes: one(["scopes"], "list"),
    client_secret: one(["oauth", "client_secret"], "secret"),
  },
};

// Antigravity reads only a client id and secret; it picks its own loopback callback port and the provider's scopes.
export const ANTIGRAVITY_OAUTH: OAuthSpec = {
  fields: {
    client_id: one(["oauth", "clientId"], "string"),
    callback_port: [],
    scopes: [],
    client_secret: one(["oauth", "clientSecret"], "secret"),
  },
};

const FIELDS = ["client_id", "callback_port", "scopes", "client_secret"] as const;
const PORT_URL = /^http:\/\/localhost:(\d{1,5})\/callback$/;
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const encode = (kind: Kind, v: unknown): unknown =>
  kind === "words" ? (v as string[]).join(" ") : kind === "portUrl" ? `http://localhost:${v}/callback` : v;

function decode(kind: Kind, v: unknown): unknown {
  if (kind === "string" || kind === "secret") return typeof v === "string" && v !== "" ? v : undefined;
  if (kind === "port") return isPort(v) ? v : undefined;
  if (kind === "list") return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
  if (kind === "words") return typeof v === "string" ? v.split(/\s+/).filter(Boolean) : undefined;
  const port = typeof v === "string" ? Number(PORT_URL.exec(v)?.[1]) : NaN;
  return isPort(port) ? port : undefined;
}

const get = (n: NativeServer, at: Slot["at"]): unknown => {
  const top = n[at[0]];
  return at.length === 1 ? top : isObject(top) ? top[at[1]] : undefined;
};

// The top-level native keys a spec reads and writes.
export const oauthKeys = (spec: OAuthSpec | undefined): string[] =>
  spec ? [...new Set([...(spec.marker ? [spec.marker[0]] : []), ...FIELDS.flatMap((f) => spec.fields[f].map((s) => s.at[0]))])] : [];

// clientSecret: the resolved value of oauth.client_secret, when the spec writes it into the entry.
export function renderOAuth(spec: OAuthSpec | undefined, o: OAuthDef, clientSecret?: string): NativeServer {
  const out: NativeServer = {};
  if (!spec) return out;
  if (spec.marker) out[spec.marker[0]] = spec.marker[1];
  for (const f of FIELDS) {
    const v = f === "client_secret" ? clientSecret : o[f];
    if (v === undefined) continue;
    for (const { at, kind } of spec.fields[f]) {
      const value = encode(kind, v);
      if (at.length === 1) out[at[0]] = value;
      else out[at[0]] = { ...(out[at[0]] as object | undefined), [at[1]]: value };
    }
  }
  return out;
}

export type CapturedOAuth = { oauth?: OAuthDef; secret?: string } | { why: string };

// Reads the spec's keys out of a native entry. A key or sub-key the spec does not know, or a value it cannot
// map back, refuses the entry rather than dropping part of it.
export function captureOAuth(spec: OAuthSpec | undefined, n: NativeServer): CapturedOAuth {
  const keys = oauthKeys(spec).filter((k) => n[k] !== undefined);
  if (!spec || !keys.length) return {};
  const cannot = (what: string) => ({ why: `OAuth settings agentcfg cannot store (${what})` });
  if (spec.marker && n[spec.marker[0]] !== undefined && n[spec.marker[0]] !== spec.marker[1]) return cannot(spec.marker[0]);
  const slots = FIELDS.flatMap((f) => spec.fields[f]);
  for (const k of keys) {
    const nested = slots.filter((s) => s.at[0] === k && s.at.length === 2).map((s) => s.at[1]);
    if (!nested.length) continue;
    const v = n[k];
    if (!isObject(v)) return cannot(k);
    const extra = Object.keys(v).filter((x) => !nested.includes(x)).sort();
    if (extra.length) return cannot(extra.map((x) => `${k}.${x}`).join(", "));
  }
  const oauth: OAuthDef = {};
  let secret: string | undefined;
  for (const f of FIELDS) {
    const found = spec.fields[f].map((s) => ({ s, raw: get(n, s.at) }));
    if (found.every((x) => x.raw === undefined)) continue;
    if (found[0]!.raw === undefined) return cannot(found.find((x) => x.raw !== undefined)!.s.at.join("."));
    const values = found.filter((x) => x.raw !== undefined).map((x) => ({ s: x.s, v: decode(x.s.kind, x.raw) }));
    const bad = values.find((x) => x.v === undefined || JSON.stringify(x.v) !== JSON.stringify(values[0]!.v));
    if (bad) return cannot(bad.s.at.join("."));
    if (f === "client_secret") secret = values[0]!.v as string;
    else (oauth as Record<string, unknown>)[f] = values[0]!.v;
  }
  return { oauth, ...(secret !== undefined ? { secret } : {}) };
}

// What of a policy oauth table survives a render and capture through this spec: the comparison capture uses,
// so a field the agent never shows (Claude's client_secret, an empty table without a marker) is not drift.
export function projectOAuth(spec: OAuthSpec | undefined, o: OAuthDef | undefined): OAuthDef | undefined {
  if (!o || !spec) return undefined;
  const kept = Object.fromEntries(FIELDS.filter((f) => o[f] !== undefined && spec.fields[f].length).map((f) => [f, o[f]])) as OAuthDef;
  return Object.keys(kept).length || spec.marker ? kept : undefined;
}
