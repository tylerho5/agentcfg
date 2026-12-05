// The JSON the dashboard server sends and takes. The browser client imports these as types only.
import type { SourceDiffJson } from "../commands/sources.js";
import type { Project, Row } from "./model.js";

export type { Cell, CellState, Project, Row } from "./model.js";

export interface Hub {
  device: string;
  url: string;
}

export interface Overview {
  device: string;
  hub: Hub | null;
  agents: { id: string; label: string }[];
  projects: Project[];
  // this device first, then every device with a devices/<device>.toml record
  devices: string[];
  // when agents read a change, as the TUI's footer said
  note: string;
}

export interface Grid {
  project: Project;
  device: string;
  rows: Row[];
}

export interface DeviceView {
  device: string;
  self: boolean;
  hub: boolean;
  observedAt: string;
  plugins: { agent: string; id: string; scope: string; enabled: boolean }[];
  // connector and team-skill records, by key
  external: string[];
}

// A command's --json output, as `agentcfg <command> --json` prints it.
export interface CommandJson {
  status: "applied" | "planned" | "no_change" | "refused" | "conflict";
  changed: { operation: string; item: string; summary: string; entry?: { before: string | null; after: string | null } }[];
  effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string; state: string; reason?: string }[];
  unchanged: { items: string[]; reason_code: string; reason: string }[];
  needs_you: { reason_code: string; action: string }[];
  next: string[];
  commit: string | null;
  pushed: boolean | null;
  events?: LogEvent[];
}

export interface LogEvent {
  timestamp: string;
  event: string;
  item?: string;
  agent?: string;
  scope?: string;
  layer?: string;
  before?: string;
  after?: string;
  reason_code?: string;
  subject?: string;
  // a memory_sync event's commit counts
  pushed?: number;
  pulled?: number;
  resolved?: number;
  fellBack?: number;
}

// What running a command returned. confirm and plan, set together, mean the result is a plan that needs --yes: send
// confirm back with plan to apply it. refused holds the reason a toggle was not run.
export interface Outcome {
  argv: string[];
  code: number;
  result: CommandJson | null;
  error?: string;
  confirm?: string[];
  // issued by the server for exactly this argv; good once, for a few minutes
  plan?: string;
  // set on the 409 an apply gets when the plan changed since it was shown: the body is the fresh plan, with a new id when it still needs --yes
  planChanged?: boolean;
  refused?: string;
}

// An upstream source as the policy pins it, measured against its last fetched branch head; nothing is fetched to build it.
export interface SourceView {
  alias: string;
  repo: string;
  ref: string;
  follow: boolean;
  pin: string;
  // the cached head of ref; null until the source has been fetched on this device
  head: string | null;
  behind: number | null;
  // skill folders that differ between the pin and the cached head
  changedSkills: string[];
  // on and off are what source on and off write; some is any narrower entry
  reach: "on" | "off" | "some";
  skillsPath: string;
  skills: string[] | null;
  pick: string[] | null;
  exclude: string[];
  modes: Record<string, string>;
}

// source diff --json: the command's result plus the commits and per-skill patches since the pin.
export interface SourceDiffOutcome extends Outcome {
  result: (CommandJson & Partial<SourceDiffJson>) | null;
}

// Memory sync health. Counts, store ids, device names, states and times only: never a memory file's name or contents.
export interface MemoryView {
  // false when this device has no memory repo; why says what to run
  installed: boolean;
  why?: string;
  lastPull: string | null;
  lastPush: string | null;
  // whether the hub's watcher, which runs the memory daemon, is on
  watcher: boolean;
  stores: { id: string; enabled: boolean; folders: number; state: "ok" | "off" | "skipped" }[];
  held: number;
  unresolved: number;
  conflicts: { memory: number; instructions: number };
  // each device's last memory commit in the memory repo: when the pass committed, which is before it pushed
  devices: { device: string; lastCommit: string | null }[];
  needs: { reason_code: string; count: number; text: string }[];
}

// The hub's own history from its journal, one entry per UTC day, oldest first.
export interface Trends {
  days: string[];
  // runs by outcome, and every push the remote refused, which no run owns: a sync run whose push failed is also a failed run
  sync: { ok: number; failed: number; pushRefused: number }[];
  // commits moved by the passes the journal holds, which are only those that moved something
  memory: { commits: number; conflicts: number; failed: number }[];
  totals: {
    syncRuns: number;
    syncFailed: number;
    pushesRefused: number;
    lastOkSync: string | null;
    memoryActivePasses: number;
    memoryCommits: number;
    merges: number;
    conflictCopies: number;
    memoryFailed: number;
  };
}

export interface ToggleRequest {
  // a project's identity or checkout path; "" is user scope
  project: string;
  item: string;
  agents: string[];
}

export interface RunRequest {
  argv: string[];
  // the plan id a plan outcome carried; applying a plan without one is refused
  plan?: string;
}
