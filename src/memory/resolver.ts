import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Runner } from "../exec.js";
import type { MemoryConfig } from "./config.js";
import { conflictPath } from "./copy.js";
import { preferOurs, type ConflictInput, type Resolution } from "./merge.js";
import { RESOLVER_PROMPT } from "./resolver-prompt.js";

// claude -p flags: --setting-sources "" (no user/project/local settings or hooks), --strict-mcp-config (no MCP servers), --no-session-persistence, --disable-slash-commands, --tools "" (no tools)
export const DEFAULT_CLAUDE_RESOLVER = [
  "claude", "-p", "--model", "haiku", "--setting-sources", "", "--strict-mcp-config",
  "--no-session-persistence", "--disable-slash-commands", "--tools", "",
];

const FENCED = /^```[^\n]*\n([\s\S]*)```$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

const hasFrontmatter = (s: string | null) => s !== null && FRONTMATTER.test(s);

function valid(text: string, input: ConflictInput): boolean {
  if (!text.trim()) return false;
  if (![input.base, input.ours, input.theirs].some(hasFrontmatter)) return true;
  const fm = FRONTMATTER.exec(text);
  return !!fm && /^name:/m.test(fm[1]!);
}

export async function resolveConflict(input: ConflictInput, cfg: MemoryConfig["resolver"], run: Runner): Promise<Resolution> {
  if (!cfg) return { kind: "fallback", reason: "no resolver configured" };
  const [cmd, ...args] = cfg.command;
  const stdin = `${RESOLVER_PROMPT}\n\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\`\n`;
  let out: string;
  let cwd: string | undefined;
  try {
    cwd = mkdtempSync(join(tmpdir(), "agentcfg-resolver-"));
    const r = await run(cmd!, args, {
      cwd,
      input: stdin,
      env: { ...process.env, AGENTCFG_NO_SYNC: "1" },
      timeoutMs: cfg.timeoutS * 1000,
    });
    if (r.status !== 0) return { kind: "fallback", reason: `resolver exited ${r.status}` };
    out = r.stdout;
  } catch (e) {
    return { kind: "fallback", reason: `resolver could not run: ${(e as Error).message}` };
  } finally {
    try {
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    } catch {
      // a leftover empty temp dir is harmless
    }
  }
  let text = out.trim();
  if (text === "DELETE") {
    return input.ours === null || input.theirs === null
      ? { kind: "deleted" }
      : { kind: "fallback", reason: "resolver replied DELETE but neither side deleted the fact" };
  }
  const fenced = FENCED.exec(text);
  if (fenced) text = fenced[1]!;
  else text = out;
  text = text.trimStart();
  if (!valid(text, input)) return { kind: "fallback", reason: "resolver output is not valid memory markdown" };
  return { kind: "merged", text };
}

export function applyFallback(clone: string, input: ConflictInput, _device: string, now: Date): string {
  const at = (rel: string) => join(clone, ...rel.split("/"));
  const time = (iso: string) => Date.parse(iso);
  const oursNewer = preferOurs(time(input.oursTime), time(input.theirsTime), input.oursDevice, input.theirsDevice);
  const [kept, other, otherDevice] = oursNewer
    ? [input.ours, input.theirs, input.theirsDevice]
    : [input.theirs, input.ours, input.oursDevice];
  const path = [input.store, ...(input.key ? input.key.split("/") : []), input.file].join("/");
  mkdirSync(dirname(at(path)), { recursive: true });
  if (kept === null) rmSync(at(path), { force: true });
  else writeFileSync(at(path), kept);
  if (other === null) return "";

  const rel = conflictPath(clone, input.store, input.key, input.file, otherDevice, now);
  mkdirSync(dirname(at(rel)), { recursive: true });
  writeFileSync(at(rel), other);
  return rel;
}
