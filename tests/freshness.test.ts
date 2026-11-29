import { mkdirSync, utimesSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Device } from "../src/device.js";
import { MAX_POLL_MS, REMOTE_POLL_MS, settledEdits, startFreshness } from "../src/hooks/watch.js";
import { remoteMoved } from "../src/repo.js";
import { commitSkillEdits } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

type Obs = { remote: boolean | null; dirty: string | null };

// Drives startFreshness tick by tick: each tick answers with the next observation.
async function drive(observations: Obs[]) {
  const waits: number[] = [];
  let pokes = 0;
  let next: (() => void) | null = null;
  const queue = [...observations];
  const f = startFreshness({
    check: async () => queue.shift()!,
    poke: () => void pokes++,
    setTimer: (fn, ms) => {
      waits.push(ms);
      next = fn;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => undefined,
  });
  for (let i = 0; i < observations.length; i++) {
    const fn = next!;
    next = null;
    fn();
    await new Promise((r) => setTimeout(r, 0));
  }
  f.close();
  return { waits, pokes };
}

describe("startFreshness", () => {
  it("pokes the watcher while the remote is ahead of the clone, and not otherwise", async () => {
    const r = await drive([{ remote: false, dirty: null }, { remote: true, dirty: null }, { remote: true, dirty: null }, { remote: false, dirty: null }]);
    expect(r.pokes).toBe(2);
  });

  it("backs off while the remote cannot be read, and returns to the poll interval once it can", async () => {
    const r = await drive([{ remote: null, dirty: null }, { remote: null, dirty: null }, { remote: false, dirty: null }]);
    expect(r.waits).toEqual([REMOTE_POLL_MS, REMOTE_POLL_MS * 2, REMOTE_POLL_MS * 4, REMOTE_POLL_MS]);
    const long = await drive(Array.from({ length: 12 }, () => ({ remote: null, dirty: null })));
    expect(Math.max(...long.waits)).toBe(MAX_POLL_MS);
  });

  it("pokes once per settled set of library edits", async () => {
    const r = await drive([{ remote: false, dirty: "a@1" }, { remote: false, dirty: "a@1" }, { remote: false, dirty: null }, { remote: false, dirty: "a@2" }]);
    expect(r.pokes).toBe(2);
  });
});

function clones() {
  const root = tempDir();
  const bare = remote(root, "", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
  const [a, b] = ["a", "b"].map((n) => {
    const clone = join(root, n);
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", n);
    git(clone, "config", "user.email", `${n}@example.com`);
    return clone;
  });
  return { root, a: a!, b: b! };
}

describe("remoteMoved", () => {
  it("is true once another clone pushed, false after a fetch, and null when the remote is unreachable", async () => {
    const { root, a, b } = clones();
    expect(await remoteMoved(a)).toBe(false);
    writeFileSync(join(b, "x.txt"), "x");
    git(b, "add", "x.txt");
    git(b, "commit", "-qm", "x");
    git(b, "push", "-q");
    expect(await remoteMoved(a)).toBe(true);
    git(a, "fetch", "-q");
    expect(await remoteMoved(a)).toBe(false);
    git(a, "remote", "set-url", "origin", join(root, "missing.git"));
    expect(await remoteMoved(a)).toBe(null);
  }, 30_000);
});

describe("settled library edits", () => {
  const age = (file: string, ms: number) => {
    const t = (Date.now() - ms) / 1000;
    utimesSync(file, t, t);
  };

  it("names an edit once it has been still for a minute, and nothing while it is fresh or the clone is clean", async () => {
    const { a } = clones();
    expect(await settledEdits(a)).toBe(null);
    const skill = join(a, "pr", "SKILL.md");
    writeFileSync(skill, "---\nname: pr\ndescription: edited\n---\n");
    expect(await settledEdits(a)).toBe(null);
    age(skill, 90_000);
    expect(await settledEdits(a)).toBe(null);
    age(join(a, "pr"), 90_000);
    expect(await settledEdits(a)).toMatch(/^pr\/SKILL\.md@/);
  }, 30_000);

  it("dates a deletion-only edit by its skill folder, so the sync that follows finds it settled", async () => {
    const { a } = clones();
    const extra = join(a, "pr", "notes.md");
    writeFileSync(extra, "n");
    git(a, "add", "pr/notes.md");
    git(a, "commit", "-qm", "notes");
    rmSync(extra);
    expect(await settledEdits(a)).toBe(null);
    age(join(a, "pr"), 120_000);
    age(join(a, "pr", "SKILL.md"), 120_000);
    expect(await settledEdits(a)).toMatch(/^pr\/notes\.md@\d+$/);
  }, 30_000);

  it("commits a library skill edit two minutes after it was last touched", async () => {
    const { a } = clones();
    mkdirSync(join(a, "pr"), { recursive: true });
    const skill = join(a, "pr", "SKILL.md");
    writeFileSync(skill, "---\nname: pr\ndescription: edited\n---\n");
    age(skill, 120_000);
    age(join(a, "pr"), 120_000);
    const out = { changed: [], needsYou: [] };
    const device = { device: "a", repo: a, searchRoots: [] } as unknown as Device;
    expect(await commitSkillEdits(device, out, new Date())).toBe(true);
    expect(git(a, "status", "--porcelain")).toBe("");
  }, 30_000);
});
