import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { runGit, type GitResult } from "./git.js";
import { appendJournal, utc } from "./journal.js";
import { NAME } from "./name.js";
import type { NeedsYou, Unchanged } from "./output.js";
import { saveState, type State } from "./state.js";

// An overlay is an edit agentcfg made to a tracked file, hidden from git with `update-index --skip-worktree`.
// `base` is the index blob the edit was made on; `wrote` the sha256 of the bytes agentcfg last wrote.
export interface Overlay {
  worktree: string;
  rel: string;
  base: string;
  wrote: string;
}

export type Gate =
  | { kind: "plain" }
  | { kind: "overlay"; worktree: string; rel: string; base: string }
  | { kind: "skip" }
  | { kind: "refused"; needsYou: NeedsYou };

export interface OverlayReport {
  needsYou: NeedsYou[];
  unchanged: Unchanged[];
}

const PREFIX = "overlay:";
const key = (file: string) => `${PREFIX}${file}`;

export function readOverlay(state: State, file: string): Overlay | null {
  try {
    const v = JSON.parse(state.keys[key(file)] ?? "null") as Overlay | null;
    return v && typeof v.worktree === "string" && typeof v.rel === "string" ? v : null;
  } catch {
    return null;
  }
}

const putOverlay = (state: State, file: string, o: Overlay | null) => {
  if (o) state.keys[key(file)] = JSON.stringify(o);
  else delete state.keys[key(file)];
};

export const overlayFiles = (state: State): string[] =>
  Object.keys(state.keys).filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length)).sort();

// Every per-entry record agentcfg keeps for one file; the overlay lasts while any of them does.
const entryKeys = (state: State, file: string) => ({
  keys: Object.keys(state.keys).filter((k) => k.startsWith(`override:${file}:`) || k === `pluginwrote:${file}`),
  hashes: Object.keys(state.hashes).filter((k) => k.startsWith(`codex:${file}:`)),
});

export function ownedIn(state: State, file: string): boolean {
  const { keys, hashes } = entryKeys(state, file);
  return keys.length > 0 || hashes.length > 0;
}

// The file now holds the repo's version: the per-entry records describe edits that are gone.
function dropEntries(state: State, file: string) {
  const { keys, hashes } = entryKeys(state, file);
  for (const k of keys) delete state.keys[k];
  for (const k of hashes) delete state.hashes[k];
}

const relOf = (wt: string, file: string) => relative(wt, file).split(sep).join("/");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const git = (wt: string, args: string[]): Promise<GitResult | null> => runGit(wt, args).catch(() => null);
const out = async (wt: string, args: string[]) => {
  const r = await git(wt, args);
  return r?.status === 0 ? r.stdout : null;
};

function rawHash(file: string): string | null {
  try {
    return sha256(readFileSync(file));
  } catch {
    return null;
  }
}

interface IndexEntry {
  flag: boolean;
  blob: string;
  stage: number;
}

// undefined when git could not answer, null when the path is not in the index.
async function indexEntry(wt: string, rel: string): Promise<IndexEntry | null | undefined> {
  const r = await git(wt, ["--literal-pathspecs", "ls-files", "-s", "-v", "-z", "--", rel]);
  if (r?.status !== 0) return undefined;
  const m = /^(\S) \d+ ([0-9a-f]+) (\d)\t/.exec(r.stdout.split("\0")[0] ?? "");
  return m ? { flag: m[1]!.toUpperCase() === "S", blob: m[2]!, stage: Number(m[3]) } : null;
}

// The blob git would store for the file now, through its filters, so autocrlf does not read as a change.
const contentBlob = (wt: string, rel: string) => out(wt, ["hash-object", "--", rel]);
const flag = (wt: string, rel: string, on: boolean) => git(wt, ["update-index", on ? "--skip-worktree" : "--no-skip-worktree", "--", rel]);
const restore = (wt: string, rel: string) => git(wt, ["checkout-index", "-f", "--", rel]);

function journal(file: string, before: string, after: string) {
  try {
    appendJournal([{ timestamp: utc(new Date()), event: "overlay", item: file, agent: "all", scope: "repo", layer: "git", before, after, reason_code: null }]);
  } catch {
    // the journal is a record, never a reason to stop
  }
}

const refused = (reason_code: string, action: string): Gate => ({ kind: "refused", needsYou: { reason_code, action } });

export const handEditedText = (wt: string, rel: string, file: string) =>
  `${file} changed after ${NAME} edited it, so ${NAME} left it. To keep your version and let git see it again, run git -C "${wt}" update-index --no-skip-worktree -- ${rel}.`;

// Read-only: whether a planner may write `file` in worktree `wt`, and how. `trusted` is false when the agent
// that reads the file will not load it from this worktree; then a tracked file gets no overlay.
export async function overlayGate(wt: string, file: string, state: State, trusted = true): Promise<Gate> {
  const rel = relOf(wt, file);
  const e = await indexEntry(wt, rel);
  if (e === undefined) return refused("tracked_check_failed", `git ls-files failed in ${wt}; fix the checkout, then sync again.`);
  if (e === null) return { kind: "plain" };
  if (!trusted) return { kind: "skip" };
  const rec = readOverlay(state, file);
  const take: Gate = { kind: "overlay", worktree: wt, rel, base: e.blob };
  const dirty = refused(
    "tracked_file_dirty",
    `${file} is tracked by git and has uncommitted changes, so ${NAME} did not edit it; its edit would hide your change from git. Commit or discard the change, then sync again.`,
  );
  if (e.stage !== 0) return dirty;
  if (e.flag) {
    if (!rec) {
      return refused(
        "skip_worktree_foreign",
        `${file} is marked skip-worktree and ${NAME} did not set that flag, so it left the file alone. To clear it, run git -C "${wt}" update-index --no-skip-worktree -- ${rel}; git status then shows what the flag hid, and git -C "${wt}" checkout -- ${rel} drops it.`,
      );
    }
    if (rawHash(file) === rec.wrote || (await contentBlob(wt, rel)) === e.blob) return take;
    return refused("overlay_hand_edited", handEditedText(wt, rel, file));
  }
  if ((await out(wt, ["config", "--bool", "core.sparseCheckout"])) === "true") {
    return refused("sparse_checkout", `${wt} uses sparse checkout, so ${NAME} does not edit the tracked ${rel} there.`);
  }
  // git diff does not stat an assume-unchanged file, so compare the content itself too.
  const clean =
    (await git(wt, ["diff", "--quiet", "--", rel]))?.status === 0 &&
    (await git(wt, ["diff", "--cached", "--quiet", "--", rel]))?.status === 0 &&
    (await contentBlob(wt, rel)) === e.blob;
  if (clean || (rec && rawHash(file) === rec.wrote)) return take;
  return dirty;
}

export class OverlayBusyError extends Error {
  constructor(readonly path: string, why: string) {
    super(`${path}: git could not mark it skip-worktree (${why})`);
    this.name = "OverlayBusyError";
  }
}

// The step editFile runs just before its rename: record the bytes, then set the flag. A failed flag rolls the record back.
export function overlayWriter(state: State, file: string, g: { worktree: string; rel: string; base: string }) {
  return async (next: string): Promise<void> => {
    const prev = state.keys[key(file)];
    const had = readOverlay(state, file);
    putOverlay(state, file, { worktree: g.worktree, rel: g.rel, base: g.base, wrote: sha256(Buffer.from(next, "utf8")) });
    const blocked = saveState(state);
    const r = blocked ? null : await flag(g.worktree, g.rel, true);
    if (r?.status !== 0) {
      if (prev === undefined) delete state.keys[key(file)];
      else state.keys[key(file)] = prev;
      if (!blocked) saveState(state);
      throw new OverlayBusyError(file, blocked?.action ?? (r?.stderr.trim() || "git failed"));
    }
    if (!had) journal(file, "tracked", "overlay");
  };
}

// Takes agentcfg's edit out of a file: the repo's version comes back when the content is what agentcfg wrote
// or already the repo's; otherwise the content stays and git sees it. Returns false when it kept the content.
async function takeOut(state: State, file: string, rec: Overlay): Promise<boolean> {
  const mine = rawHash(file) === rec.wrote || (await contentBlob(rec.worktree, rec.rel)) === (await indexEntry(rec.worktree, rec.rel))?.blob;
  await flag(rec.worktree, rec.rel, false);
  if (mine) await restore(rec.worktree, rec.rel);
  return mine;
}

// Before render: bring each record in line with what git and the file say now (pull, reset, a cleared flag).
export async function preflightOverlays(state: State, inScope: (wt: string) => boolean): Promise<OverlayReport> {
  const report: OverlayReport = { needsYou: [], unchanged: [] };
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec) {
      putOverlay(state, file, null);
      continue;
    }
    const { worktree: wt, rel } = rec;
    if (!existsSync(wt)) {
      dropEntries(state, file);
      putOverlay(state, file, null);
      continue;
    }
    if (!inScope(wt)) continue;
    const e = await indexEntry(wt, rel);
    if (e === undefined) continue;
    if (e === null) {
      dropEntries(state, file);
      putOverlay(state, file, null);
      continue;
    }
    const wrote = rawHash(file) === rec.wrote;
    const asIndex = async () => (await contentBlob(wt, rel)) === e.blob;
    if (e.blob !== rec.base) {
      if (wrote) {
        await flag(wt, rel, false);
        await restore(wt, rel);
      } else if (await asIndex()) {
        if (e.flag) await flag(wt, rel, false);
      } else {
        if (e.flag) await flag(wt, rel, false);
        dropEntries(state, file);
        putOverlay(state, file, null);
        report.needsYou.push({ reason_code: "overlay_hand_edited", action: `${file} changed after ${NAME} edited it and the repo moved on, so ${NAME} let go of it and git sees your version. Commit or discard it, then sync again.` });
        continue;
      }
      dropEntries(state, file);
      putOverlay(state, file, { ...rec, base: e.blob });
      continue;
    }
    if (!e.flag) {
      if (wrote) await flag(wt, rel, true);
      else if (await asIndex()) dropEntries(state, file);
      else {
        dropEntries(state, file);
        putOverlay(state, file, null);
        journal(file, "overlay", "released");
        report.unchanged.push({ items: [], reason_code: "overlay_unflagged", reason: `${file} lost its skip-worktree flag and was changed by hand, so ${NAME} let go of it and git sees it again` });
      }
    }
  }
  return report;
}

// After render: a file with no entry agentcfg owns goes back to the repo's version and loses its flag.
export async function settleOverlays(state: State, inScope: (wt: string) => boolean): Promise<OverlayReport> {
  const report: OverlayReport = { needsYou: [], unchanged: [] };
  for (const file of overlayFiles(state)) {
    const rec = readOverlay(state, file);
    if (!rec || !inScope(rec.worktree) || ownedIn(state, file)) continue;
    if (!existsSync(rec.worktree) || !(await indexEntry(rec.worktree, rec.rel))) {
      putOverlay(state, file, null);
      continue;
    }
    const mine = await takeOut(state, file, rec);
    putOverlay(state, file, null);
    journal(file, "overlay", "released");
    if (!mine) report.needsYou.push({ reason_code: "overlay_hand_edited", action: `${file} changed after ${NAME} edited it; ${NAME} no longer needs the edit, so it let go of the file and git sees your version. Commit or discard it.` });
  }
  return report;
}
