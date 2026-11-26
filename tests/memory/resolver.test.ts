import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";
import type { RunOptions, Runner } from "../../src/exec.js";
import type { ConflictInput } from "../../src/memory/merge.js";
import { applyFallback, resolveConflict } from "../../src/memory/resolver.js";
import { tempDir } from "../helpers/git.js";

const syncSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../src/sync.js", async (orig) => ({ ...(await orig<typeof import("../../src/sync.js")>()), sync: syncSpy }));

const FACT = "---\nname: pref\ndescription: d\n---\nbody\n";
const input: ConflictInput = {
  store: "claude", key: "proj", file: "pref.md",
  base: "---\nname: pref\n---\nold\n", ours: FACT, theirs: "---\nname: pref\n---\nother\n",
  oursDevice: "pro", theirsDevice: "workstation",
  oursTime: "2026-11-07T10:00:00+00:00", theirsTime: "2026-11-07T11:00:00+00:00",
};
const cfg = { command: ["claude", "-p"], timeoutS: 90 };
const ok = (stdout: string, status = 0): Runner => async () => ({ status, stdout, stderr: "" });
const enoent = Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
const timedOut = Object.assign(new Error("timed out"), { code: "ETIMEDOUT", killed: true });

describe("resolveConflict", () => {
  it.each([
    ["a valid file", ok(FACT), { kind: "merged", text: FACT }],
    ["a fenced file", ok("```markdown\n" + FACT + "```\n"), { kind: "merged", text: FACT }],
    ["DELETE when both sides edited", ok("DELETE\n"), { kind: "fallback", reason: "resolver replied DELETE, which is not allowed" }],
    ["a deleted ours keeps theirs without running the command", ok("DELETE\n"), { kind: "merged", text: "---\nname: pref\n---\nother\n" }, { ours: null }],
    ["a deleted theirs keeps ours without running the command", ok("DELETE\n"), { kind: "merged", text: FACT }, { theirs: null }],
    ["both sides deleted", ok("DELETE\n"), { kind: "fallback", reason: "both sides deleted" }, { ours: null, theirs: null }],
    ["a sentence before the frontmatter", ok("Here is the merged file:\n" + FACT), { kind: "fallback" }],
    ["frontmatter without a name", ok("---\ndescription: d\n---\nbody\n"), { kind: "fallback" }],
    ["empty output", ok("  \n"), { kind: "fallback" }],
    ["a non-zero exit", ok(FACT, 1), { kind: "fallback" }],
    ["a timeout", async () => { throw timedOut; }, { kind: "fallback" }],
    ["a missing command", async () => { throw enoent; }, { kind: "fallback" }],
  ] as [string, Runner, object, Partial<ConflictInput>?][])("%s", async (_n, runner, want, over) => {
    expect(await resolveConflict({ ...input, ...over }, cfg, runner)).toMatchObject(want);
  });

  it("falls back without running anything when no resolver is configured", async () => {
    const runner = vi.fn(ok(FACT));
    expect((await resolveConflict(input, undefined, runner)).kind).toBe("fallback");
    expect(runner).not.toHaveBeenCalled();
  });

  it("runs with AGENTCFG_NO_SYNC=1, the timeout and the conflict on stdin, in an empty temp dir it removes after", async () => {
    let seen: RunOptions | undefined;
    let cmd: string[] = [];
    let cwdEntries: string[] | null = null;
    await resolveConflict(input, { command: ["pi", "-p", "--no-tools"], timeoutS: 7 }, async (c, a, o) => {
      seen = o;
      cmd = [c, ...a];
      cwdEntries = o?.cwd ? readdirSync(o.cwd) : null;
      return { status: 0, stdout: FACT, stderr: "" };
    });
    expect(cmd).toEqual(["pi", "-p", "--no-tools"]);
    expect(cwdEntries).toEqual([]);
    expect(existsSync(seen!.cwd!)).toBe(false);
    expect(seen?.env?.AGENTCFG_NO_SYNC).toBe("1");
    expect(seen?.timeoutMs).toBe(7000);
    expect(seen?.input).toMatch(/^Two devices changed the same memory file\./);
    const json = seen!.input!.split("```json\n")[1]!.replace(/\n```\n?$/, "");
    expect(JSON.parse(json)).toEqual(input);
  });
});

describe("applyFallback", () => {
  let clone: string;
  const now = new Date("2026-11-07T15:30:00Z");
  const path = (...p: string[]) => join(clone, ...p);
  beforeEach(() => {
    clone = tempDir();
    mkdirSync(path("claude", "proj"), { recursive: true });
    writeFileSync(path("claude", "proj", "pref.md"), "<<<<<<< conflict markers\n");
  });

  it("keeps the newer side in place and files the other", () => {
    const rel = applyFallback(clone, input, "pro", now);
    expect(readFileSync(path("claude", "proj", "pref.md"), "utf8")).toBe(input.theirs);
    expect(rel).toBe(".conflicts/claude/proj/pref.md.pro.20261107T153000Z.md");
    expect(readFileSync(path(...rel.split("/")), "utf8")).toBe(input.ours);
  });

  it("files the older side under the device that wrote it, with a unique name", () => {
    const newerOurs = { ...input, oursTime: "2026-11-07T12:00:00+00:00" };
    const first = applyFallback(clone, newerOurs, "pro", now);
    const second = applyFallback(clone, newerOurs, "pro", now);
    expect(first).toContain(".workstation.");
    expect(second).toBe(first.replace(/\.md$/, ".2.md"));
    expect(readFileSync(path("claude", "proj", "pref.md"), "utf8")).toBe(input.ours);
  });

  it.each([
    ["ours", { oursTime: "garbage" }, "theirs"],
    ["theirs", { theirsTime: "garbage" }, "ours"],
  ])("treats an unparseable %s time as older", (_n, over, kept) => {
    applyFallback(clone, { ...input, ...over }, "pro", now);
    expect(readFileSync(path("claude", "proj", "pref.md"), "utf8")).toBe(input[kept as "ours" | "theirs"]);
  });

  it("keeps the edit when the newer side deleted the file, and files nothing", () => {
    const rel = applyFallback(clone, { ...input, theirs: null, theirsTime: "2026-11-08T00:00:00+00:00" }, "pro", now);
    expect(rel).toBe("");
    expect(readFileSync(path("claude", "proj", "pref.md"), "utf8")).toBe(input.ours);
    expect(existsSync(path(".conflicts"))).toBe(false);
  });

  it("files nothing when the older side deleted the file", () => {
    const rel = applyFallback(clone, { ...input, ours: null }, "pro", now);
    expect(rel).toBe("");
    expect(readFileSync(path("claude", "proj", "pref.md"), "utf8")).toBe(input.theirs);
    expect(existsSync(path(".conflicts"))).toBe(false);
  });
});

describe("hook under AGENTCFG_NO_SYNC", () => {
  beforeEach(() => syncSpy.mockClear());

  it("does nothing", async () => {
    const out = await run(["hook", "sync"], { env: { ...process.env, AGENTCFG_NO_SYNC: "1" }, cwd: tempDir() });
    expect(out).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it("still syncs without it", async () => {
    const env = { ...process.env };
    delete env.AGENTCFG_NO_SYNC;
    await run(["hook", "sync"], { env, cwd: tempDir() });
    expect(syncSpy).toHaveBeenCalled();
  });
});
