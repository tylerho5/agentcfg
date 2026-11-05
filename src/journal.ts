import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, loadDevice } from "./device.js";
import { storeBlock } from "./fsedit.js";
import { runGit } from "./git.js";
import { POLICY_FILE } from "./name.js";
import type { Result } from "./output.js";
import type { NeedsYou } from "./output.js";

export interface JournalEvent {
  timestamp: string;
  event: string;
  item: string;
  agent: string;
  scope: string;
  layer: string;
  before: string;
  after: string;
  reason_code: string | null;
}

export interface LogLine extends JournalEvent {
  subject?: string;
}

export const journalFile = () => join(configDir(), "journal.jsonl");
export const utc = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export function appendJournal(events: JournalEvent[]): NeedsYou | null {
  if (!events.length) return null;
  const blocked = storeBlock(journalFile());
  if (blocked) return blocked;
  mkdirSync(configDir(), { recursive: true });
  appendFileSync(journalFile(), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return null;
}

export function readJournal(): JournalEvent[] {
  let raw = "";
  try {
    raw = readFileSync(journalFile(), "utf8");
  } catch {
    return [];
  }
  const out: JournalEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JournalEvent);
    } catch {
      // a torn line from an interrupted append
    }
  }
  return out;
}

export async function log(opts: { since?: Date }): Promise<LogLine[]> {
  const since = opts.since ? utc(opts.since) : "";
  const lines: LogLine[] = readJournal().filter((e) => e.event !== "sync" && e.timestamp >= since);
  let repo: string | null = null;
  try {
    repo = loadDevice().repo;
  } catch {
    repo = null;
  }
  if (repo) {
    const args = ["log", "--format=%cI%x09%h%x09%s", ...(opts.since ? [`--since=${opts.since.toISOString()}`] : []), "--", POLICY_FILE];
    const r = await runGit(repo, args).catch(() => null);
    for (const row of (r?.status === 0 ? r.stdout : "").split("\n")) {
      const [time, sha, ...subject] = row.split("\t");
      if (!time || !sha) continue;
      lines.push({
        timestamp: utc(new Date(time)), event: "commit", item: POLICY_FILE, agent: "all", scope: "everywhere",
        layer: "policy", before: "", after: sha, reason_code: null, subject: subject.join("\t"),
      });
    }
  }
  return lines.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}

export function formatLogLine(l: LogLine): string {
  if (l.event === "commit") return `${l.timestamp} commit ${l.after} ${l.subject ?? ""}`.trimEnd();
  return `${l.timestamp} ${l.event} ${l.item} | ${l.agent} x ${l.scope} | ${l.layer} | ${l.before} -> ${l.after}${l.reason_code ? ` | ${l.reason_code}` : ""}`;
}

export function logResult(): Result {
  return {
    status: "no_change", changed: [], effect: [], unchanged: [{ items: [], reason_code: "log", reason: "Current state. The log records earlier changes", text: "Current state. The log records earlier changes." }], needsYou: [], next: [],
    changedText: "Nothing. Log is read-only.", effectNote: "None. This command reads history.",
  };
}

