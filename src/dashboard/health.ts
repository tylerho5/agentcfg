// Read-only views of memory sync and of the hub's history. Each reads what the CLI's own readers read
// (memory state, the memory repo, the journal) and writes nothing, takes no lock and fetches nothing.
import type { Workspace } from "../commands/common.js";
import { triggersOf } from "../device.js";
import { runGit } from "../git.js";
import { readJournal, type JournalEvent } from "../journal.js";
import { listConflictPaths, parseConflict } from "../memory/conflicts.js";
import { FILE_STORES } from "../memory/files.js";
import { isReady, memoryReady } from "../memory/ready.js";
import { memoryStatus } from "../memory/status.js";
import { NAME } from "../name.js";
import type { SyncDeps } from "../sync.js";
import type { MemoryView, Trends } from "./api.js";

const DAY_MS = 86_400_000;
const STALE_MS = DAY_MS;
const INSTRUCTION_STORES = new Set<string>(FILE_STORES.map((s) => s.id));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The CLI's Needs you text for memory names folders and files, so the dashboard writes its own from the counts.
function memoryNeeds(view: Omit<MemoryView, "needs">, codes: string[], hub: string, now: number): MemoryView["needs"] {
  const out: MemoryView["needs"] = [];
  const add = (reason_code: string, count: number, text: string) => out.push({ reason_code, count, text });
  const conflicts = view.conflicts.memory + view.conflicts.instructions;
  if (conflicts) {
    add("memory_conflict_copies", conflicts,
      `${plural(conflicts, "conflict copy", "conflict copies")} ${conflicts === 1 ? "waits" : "wait"} to be settled (${view.conflicts.memory} memory, ${view.conflicts.instructions} instruction ${view.conflicts.instructions === 1 ? "file" : "files"}). On ${hub}, run ${NAME} memory conflicts list, then resolve each`);
  }
  if (view.unresolved) {
    add("memory_folder_unresolved", view.unresolved,
      `${plural(view.unresolved, "memory folder")} on ${hub} ${view.unresolved === 1 ? "has" : "have"} no known project yet. Run ${NAME} memory status there to see ${view.unresolved === 1 ? "it" : "them"}`);
  }
  for (const s of view.stores.filter((x) => x.state === "skipped")) {
    add("memory_store_skipped", 1, `Memory store ${s.id} is skipped on ${hub}. Run ${NAME} memory check-store ${s.id} there`);
  }
  if (codes.includes("memory_mirror_diverged")) {
    add("memory_mirror_diverged", 1, `The memory mirror has history ${hub} cannot merge. Run ${NAME} memory status there for the command that settles it`);
  }
  if (!view.watcher) {
    add("memory_watcher_off", 1, `The watcher is off on ${hub}, so memory syncs only when someone runs ${NAME} memory sync there. Turn it on with ${NAME} install <repo-url> --watch`);
  } else if (!view.lastPush || now - Date.parse(view.lastPush) > STALE_MS) {
    add("memory_stale", 1, `Memory on ${hub} has not pushed ${view.lastPush ? "for over a day" : "yet"}. Run ${NAME} memory sync there and read its Needs you`);
  }
  return out;
}

// Memory commits are titled "agentcfg: memory from <device>"; the subject names a device, never a file.
async function lastMemoryCommit(repo: string, device: string): Promise<string | null> {
  const r = await runGit(repo, ["log", "-1", "--format=%cI", "--fixed-strings", `--grep=${NAME}: memory from ${device}`]).catch(() => null);
  const at = r?.status === 0 ? r.stdout.trim() : "";
  return at ? new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
}

export async function memoryView(ws: Workspace, deps: SyncDeps): Promise<MemoryView> {
  const watcher = triggersOf(ws.device).watch;
  const ready = memoryReady();
  const empty = { lastPull: null, lastPush: null, watcher, stores: [], held: 0, unresolved: 0, conflicts: { memory: 0, instructions: 0 }, devices: [], needs: [] };
  const device = ws.device.device;
  // Both messages are written here: the CLI's own refusal text names the repo's path.
  const unreadable = (why: string): MemoryView => ({
    installed: false, why, ...empty,
    needs: [{ reason_code: "memory_unreadable", count: 1, text: `${why}. Run ${NAME} memory status on ${device} to see why` }],
  });
  if (!isReady(ready)) {
    // memoryReady refuses both for a device with no memory repo and for one whose repo it cannot read; only the second needs a person.
    if (!ws.device.memoryRepo) return { installed: false, why: `${device} has no memory repo. Run ${NAME} memory install <repo-url> there to sync agent memory`, ...empty };
    return unreadable(`Memory is set up on ${device}, but its memory.toml is missing or invalid`);
  }
  const status = await memoryStatus(deps);
  if (!("stores" in status)) return unreadable(`Memory status could not be read on ${device}`);
  let memory = 0;
  let instructions = 0;
  for (const rel of listConflictPaths(ready.repo)) {
    if (INSTRUCTION_STORES.has(parseConflict(ready.repo, rel).store)) instructions++;
    else memory++;
  }
  const names = [...new Set([ws.device.device, ...Object.keys(ready.cfg.devices)])];
  const view: Omit<MemoryView, "needs"> = {
    installed: true,
    lastPull: status.lastSync.pull ?? null,
    lastPush: status.lastSync.push ?? null,
    watcher,
    stores: status.stores.map((s) => ({ id: s.id, enabled: s.enabled, folders: s.folders, state: s.skipped ? "skipped" : s.enabled ? "ok" : "off" })),
    held: status.held.length,
    unresolved: status.pending.length,
    conflicts: { memory, instructions },
    devices: await Promise.all(names.map(async (device) => ({ device, lastCommit: await lastMemoryCommit(ready.repo, device) }))),
  };
  const now = (deps.clock ?? (() => new Date()))().getTime();
  return { ...view, needs: memoryNeeds(view, status.needsYou.map((n) => n.reason_code), ws.device.device, now) };
}

type MemoryEvent = JournalEvent & { pushed?: number; pulled?: number; resolved?: number; fellBack?: number };
const day = (iso: string) => iso.slice(0, 10);
const GOOD_PULL = new Set(["ok", "ahead"]);
// A sync run's own refused push is journaled beside it, a few seconds apart.
const SAME_RUN_MS = 120_000;

// A sync event holds the pull outcome in `before` and, since a run names its failed stage, that stage in `reason_code`.
// An older event has no stage, so its run counts as the pull says. A push_rejected event is either the sync run's own
// (that run reports commit_failed) or a give or deny's, which is counted apart and never marks a sync run failed.
export function trends(ws: Workspace, days: number, now: Date, events: JournalEvent[] = readJournal()): Trends {
  const self = `device:${ws.device.device}`;
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const keys = Array.from({ length: days }, (_, i) => new Date(end - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10));
  const index = new Map(keys.map((k, i) => [k, i]));
  const sync = keys.map(() => ({ ok: 0, failed: 0, pushRefused: 0 }));
  const memory = keys.map(() => ({ commits: 0, conflicts: 0, failed: 0 }));
  const totals: Trends["totals"] = {
    syncRuns: 0, syncFailed: 0, pushesRefused: 0, lastOkSync: null, memoryActivePasses: 0, memoryCommits: 0, merges: 0, conflictCopies: 0, memoryFailed: 0,
  };
  const mine = events.filter((e) => e.scope === self);
  const runs = mine.filter((e) => e.event === "sync").map((e) => ({ e, ok: GOOD_PULL.has(e.before) && !e.reason_code }));
  const pushFailedRuns = runs.filter((r) => r.e.reason_code === "commit_failed").map((r) => Date.parse(r.e.timestamp));
  for (const r of mine.filter((e) => e.event === "push_rejected")) {
    const at = Date.parse(r.timestamp);
    if (pushFailedRuns.some((t) => Math.abs(t - at) <= SAME_RUN_MS)) continue;
    const i = index.get(day(r.timestamp));
    if (i === undefined) continue;
    sync[i]!.pushRefused++;
    totals.pushesRefused++;
  }
  for (const { e, ok } of runs) {
    if (ok && (!totals.lastOkSync || e.timestamp > totals.lastOkSync)) totals.lastOkSync = e.timestamp;
    const i = index.get(day(e.timestamp));
    if (i === undefined) continue;
    totals.syncRuns++;
    if (ok) sync[i]!.ok++;
    else {
      sync[i]!.failed++;
      totals.syncFailed++;
    }
  }
  // The journal holds a memory pass only when it moved a commit, settled a merge, made a conflict copy or failed.
  for (const e of mine.filter((x) => x.event === "memory_sync") as MemoryEvent[]) {
    const i = index.get(day(e.timestamp));
    if (i === undefined) continue;
    const commits = (e.pushed ?? 0) + (e.pulled ?? 0);
    const failed = e.reason_code === "memory_sync_failed" || e.reason_code === "memory_central_unreachable" ? 1 : 0;
    memory[i]!.commits += commits;
    memory[i]!.conflicts += e.fellBack ?? 0;
    memory[i]!.failed += failed;
    totals.memoryActivePasses++;
    totals.memoryCommits += commits;
    totals.merges += e.resolved ?? 0;
    totals.conflictCopies += e.fellBack ?? 0;
    totals.memoryFailed += failed;
  }
  return { days: keys, sync, memory, totals };
}
