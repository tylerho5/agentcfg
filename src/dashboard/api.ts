// The JSON the dashboard server sends and takes. The browser client imports these as types only.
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
}

// What running a command returned. confirm holds the argv to send back with yes: true when the result is a plan
// that needs --yes; refused holds the reason a toggle was not run.
export interface Outcome {
  argv: string[];
  code: number;
  result: CommandJson | null;
  error?: string;
  confirm?: string[];
  refused?: string;
}

export interface ToggleRequest {
  // a project's identity or checkout path; "" is user scope
  project: string;
  item: string;
  agents: string[];
}

export interface RunRequest {
  argv: string[];
  yes?: boolean;
}
