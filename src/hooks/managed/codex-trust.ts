import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { replaceCodexPart } from "../../agents/codex.js";

// Codex runs a hook only after the user trusts it, and keeps that decision in config.toml as
// [hooks.state."<hooks file>:<event>:<group>:<handler>"] trusted_hash = "sha256:<hash of the hook's normalized form>".
// agentcfg writes the same record for the entries it owns, in its own part of the managed region.
export const TRUST_PART = "hook-trust";
const DEFAULT_TIMEOUT = 600;

interface Handler {
  type?: unknown;
  command?: unknown;
  timeout?: unknown;
  async?: unknown;
  statusMessage?: unknown;
  onFailure?: unknown;
  additionalContextLimit?: unknown;
}

interface Group {
  matcher?: unknown;
  hooks?: unknown;
}

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : typeof v === "object" && v !== null
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
    : v;

// "PostToolUse" -> "post_tool_use", the label Codex puts in the key.
export const eventLabel = (event: string): string => event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

// Codex hashes the sorted JSON of { event_name, matcher, hooks: [the handler] }, with the handler's defaults filled in.
export function codexHookHash(event: string, group: Group, handler: Handler): string | null {
  if (handler.type !== "command" || typeof handler.command !== "string") return null;
  const h = {
    type: "command", command: handler.command, timeout: typeof handler.timeout === "number" ? handler.timeout : DEFAULT_TIMEOUT,
    async: handler.async === true,
    ...(typeof handler.statusMessage === "string" ? { statusMessage: handler.statusMessage } : {}),
    ...(typeof handler.onFailure === "string" ? { onFailure: handler.onFailure } : {}),
    ...(typeof handler.additionalContextLimit === "number" ? { additionalContextLimit: handler.additionalContextLimit } : {}),
  };
  const identity = { event_name: eventLabel(event), ...(typeof group.matcher === "string" ? { matcher: group.matcher } : {}), hooks: [h] };
  return `sha256:${createHash("sha256").update(JSON.stringify(sorted(identity))).digest("hex")}`;
}

export interface TrustEntry {
  key: string;
  hash: string;
  name: string;
}

const realOrSame = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// One entry for each of our handlers in a hooks.json text, keyed by its place in the file. Codex names the file by
// its path as it resolved it, so a path with symlinks gets an entry for each spelling.
export function trustEntries(hooksFile: string, text: string, ownerOf: (handler: unknown) => string | null): TrustEntry[] {
  const doc = JSON.parse(text) as { hooks?: Record<string, unknown> };
  const files = [...new Set([resolve(hooksFile), realOrSame(resolve(hooksFile))])];
  const out: TrustEntry[] = [];
  for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    (groups as Group[]).forEach((g, gi) => {
      if (!Array.isArray(g?.hooks)) return;
      (g.hooks as Handler[]).forEach((h, hi) => {
        const name = ownerOf(h);
        const hash = name === null ? null : codexHookHash(event, g, h);
        if (name === null || hash === null) return;
        for (const f of files) out.push({ key: `${f}:${eventLabel(event)}:${gi}:${hi}`, hash, name });
      });
    });
  }
  return out;
}

type States = Record<string, { trusted_hash?: unknown } | undefined>;
const stateOf = (text: string): States => ((parseToml(text) as { hooks?: { state?: States } }).hooks?.state ?? {});

// config.toml with our part holding the entries Codex has no record of. A record Codex or the user wrote outside
// the part stays: the same hash needs nothing from us, another hash is a conflict that only the user can settle in /hooks.
export function withTrust(config: string | null, entries: TrustEntry[]): { text: string | undefined; stale: string[] } {
  const base = config ?? "";
  const theirs = stateOf(replaceCodexPart(base, TRUST_PART, ""));
  const mine = entries.filter((e) => theirs[e.key] === undefined).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const stale = [...new Set(entries.filter((e) => theirs[e.key] !== undefined && theirs[e.key]!.trusted_hash !== e.hash).map((e) => e.name))];
  const body = mine.map((e) => `[hooks.state.${JSON.stringify(e.key)}]\ntrusted_hash = ${JSON.stringify(e.hash)}`).join("\n\n");
  if (config === null && body === "") return { text: undefined, stale };
  const next = replaceCodexPart(base, TRUST_PART, body);
  return { text: next === base ? undefined : next, stale };
}
