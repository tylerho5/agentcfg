import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtinAgents } from "../src/agents/registry.js";
import type { Device } from "../src/device.js";
import { adopt, scanIntake, type IntakeCandidate } from "../src/intake.js";
import { parsePolicy } from "../src/policy/parse.js";
import { loadState } from "../src/state.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
const NOW = new Date("2026-11-01T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
  lib = join(home, "lib");
  mkdirSync(lib, { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const scan = () => scanIntake(device(), builtinAgents(), NOW);

function write(path: string, text: string, when = ago(60)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, when, when);
}

function skill(root: string, name: string, front = "", when = ago(60)) {
  const dir = join(root, name);
  write(join(dir, "SKILL.md"), `---\nname: ${name}\n${front}---\n`, when);
  utimesSync(dir, when, when);
  return dir;
}

const userRoot = () => join(home, ".claude/skills");
const POLICY = `[targets]\neverywhere = { repos = "*" }\n`;

function candidateOf(c: IntakeCandidate[], name: string) {
  const hit = c.find((x) => x.name === name);
  expect(hit).toBeDefined();
  return hit!;
}

describe("scanIntake", () => {
  it("folder written within 10 minutes is skipped", async () => {
    skill(userRoot(), "fresh", "", ago(9));
    skill(userRoot(), "settled", "", ago(10));
    write(join(userRoot(), "busy/SKILL.md"), "x", ago(60));
    write(join(userRoot(), "busy/notes/n.md"), "x", ago(1));
    expect((await scan()).map((c) => c.name)).toEqual(["settled"]);
  });

  it("name collision is reported, nothing moved", async () => {
    skill(lib, "pr");
    const dir = skill(userRoot(), "pr");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "collision", name: "pr", path: dir });
    expect(c!.needsYou).toMatchObject({ reason_code: "intake_collision" });
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
  });

  it("ignores links and folders without SKILL.md", async () => {
    const lnk = join(userRoot(), "linked");
    mkdirSync(userRoot(), { recursive: true });
    skill(lib, "linked");
    symlinkSync(join(lib, "linked"), lnk);
    write(join(userRoot(), "plain/readme.md"), "x");
    expect(await scan()).toEqual([]);
  });

  it("untracked repo skill folder yields a personal-or-team needsYou", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    const dir = skill(join(repo, ".claude/skills"), "local");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "personal_or_team", name: "local", path: dir });
    expect(c!.needsYou).toMatchObject({ reason_code: "personal_or_team" });
    expect(c!.needsYou!.action).toContain(dir);
  });

  it("tracked repo folder is never a candidate", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(repo, ".claude/skills"), "team");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "x");
    expect(await scan()).toEqual([]);
  });

  it("a failed tracked check skips the checkout with a needsYou", async () => {
    const repo = join(home, "code/alpha");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    skill(join(repo, ".claude/skills"), "local");
    writeFileSync(join(repo, ".git/index"), "garbage");
    const out = await scan();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "check_failed" });
    expect(out[0]!.needsYou).toMatchObject({ reason_code: "tracked_check_failed" });
  });

  it("unsafe folder names are reported, not adopted", async () => {
    skill(userRoot(), "bad name");
    const [c] = await scan();
    expect(c).toMatchObject({ kind: "unsafe_name" });
  });
});

describe("adopt", () => {
  const run = async (c: IntakeCandidate, text = POLICY, opts = {}) => adopt(c, lib, text, opts);

  it("adopts after settle and links back in place", async () => {
    const dir = skill(userRoot(), "release", "");
    const c = candidateOf(await scan(), "release");
    const out = await run(c);
    expect(readFileSync(join(lib, "release/SKILL.md"), "utf8")).toContain("name: release");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dir)).toBe(join(lib, "release"));
    expect(loadState().links[dir]).toBe(join(lib, "release"));
    expect(out.text).toContain(`give = ["skill:release"]`);
    expect(readFileSync(join(lib, "agentcfg.toml"), "utf8")).toBe(out.text);
    expect(parsePolicy(out.text, ["release"]).errors).toEqual([]);
    expect(out.changed.map((x) => x.operation)).toEqual(["adopt", "give"]);
  });

  it("adds the everywhere target when missing", async () => {
    const c = candidateOf((skill(userRoot(), "x"), await scan()), "x");
    const out = await run(c, "");
    expect(parsePolicy(out.text, ["x"]).policy.targets.everywhere).toEqual({ repos: "*" });
  });

  it.each([
    ["author", "author: Jane Doe\n", "installed/jane-doe/tp"],
    ["metadata.author", "metadata:\n  author: acme\n", "installed/acme/tp"],
    ["none", "", "tp"],
  ])("third-party (%s) goes to the right library path", async (_l, front, rel) => {
    skill(userRoot(), "tp", front);
    await run(candidateOf(await scan(), "tp"));
    expect(existsSync(join(lib, rel, "SKILL.md"))).toBe(true);
  });

  it("copies across devices when rename fails with EXDEV", async () => {
    const dir = skill(userRoot(), "cross");
    write(join(dir, "sub/a.txt"), "hello");
    for (const d of [join(dir, "sub"), dir]) utimesSync(d, ago(60), ago(60));
    const exdev = async () => {
      throw Object.assign(new Error("x"), { code: "EXDEV" });
    };
    await run(candidateOf(await scan(), "cross"), POLICY, { rename: exdev });
    expect(readFileSync(join(lib, "cross/sub/a.txt"), "utf8")).toBe("hello");
    expect(lstatSync(dir).isSymbolicLink()).toBe(true);
  });

  it("refuses without moving when the policy result has errors", async () => {
    const dir = skill(userRoot(), "z");
    const c = candidateOf(await scan(), "z");
    const out = await run(c, "this is = not [valid");
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "policy_invalid" });
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "z"))).toBe(false);
  });

  it("keeps the skill in the library and reports when linking back fails", async () => {
    const dir = skill(userRoot(), "keep");
    const failing = async () => {
      throw new Error("EPERM");
    };
    const out = await run(candidateOf(await scan(), "keep"), POLICY, { link: { creator: failing } });
    expect(existsSync(join(lib, "keep/SKILL.md"))).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(out.needsYou[0]!.action).toContain(dir);
    expect(out.text).toContain(`skill:keep`);
  });

  it("moves the folder back when the policy cannot be written", async () => {
    const dir = skill(userRoot(), "back");
    mkdirSync(join(lib, "agentcfg.toml"));
    const out = await run(candidateOf(await scan(), "back"));
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(join(lib, "back"))).toBe(false);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "adopt_failed" });
  });

  it("refuses non-adopt candidates", async () => {
    skill(lib, "pr");
    skill(userRoot(), "pr");
    const out = await run(candidateOf(await scan(), "pr"));
    expect(out.changed).toEqual([]);
    expect(out.needsYou[0]).toMatchObject({ reason_code: "intake_collision" });
  });
});
