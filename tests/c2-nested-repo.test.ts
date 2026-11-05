import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);
import { adopt, scanIntake } from "../src/intake.js";
import { loadRegistry } from "../src/agents/registry.js";
import { listLibrary, loadDevice } from "../src/device.js";
import { parsePolicy } from "../src/policy/parse.js";
import { loadState } from "../src/state.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, later, linkTarget, remote, skillFolder } from "./helpers/two-clone.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const cloneSkill = (dir: string, name: string) => {
  skillFolder(dir, name);
  git(join(dir, name), "init", "-q");
  git(join(dir, name), "add", "-A");
  git(join(dir, name), "-c", "user.name=u", "-c", "user.email=u@example.com", "commit", "-qm", "upstream");
};

describe("C2 a skill folder that is its own git clone", () => {
  slow("is reported, left in place, and never pushed as a bare gitlink", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    a.use();
    const dir = join(a.home, ".claude/skills");
    mkdirSync(dir, { recursive: true });
    cloneSkill(dir, "cloned");
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.needsYou.map((n) => n.reason_code)).toContain("intake_nested_repo");
    expect(r.needsYou.find((n) => n.reason_code === "intake_nested_repo")!.action).toMatch(/git/);
    expect(r.changed.filter((c) => c.item === "skill:cloned").map((c) => c.operation)).not.toContain("adopt");
    expect(existsSync(join(dir, "cloned/SKILL.md"))).toBe(true);
    expect(git(bare, "ls-tree", "-r", "main")).not.toMatch(/^160000/m);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).not.toContain("cloned/SKILL.md");
  });

  slow("an explicit adopt refuses rather than dropping upstream history", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    a.use();
    const dir = join(a.home, ".claude/skills");
    mkdirSync(dir, { recursive: true });
    cloneSkill(dir, "cloned");
    const deviceDef = loadDevice();
    const text = readFileSync(join(a.clone, "agentcfg.toml"), "utf8");
    const r = await adopt({ kind: "adopt", name: "cloned", path: join(dir, "cloned"), agents: ["claude"] }, deviceDef.repo, text, {
      now: later(), state: loadState(),
    });
    expect(r.changed).toEqual([]);
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["intake_nested_repo"]);
    expect(existsSync(join(dir, "cloned/.git"))).toBe(true);
    expect(existsSync(join(a.clone, "cloned"))).toBe(false);
  });

  slow("the scan reports the folder as intake_nested_repo for the library", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    a.use();
    const dir = join(a.home, ".claude/skills");
    mkdirSync(dir, { recursive: true });
    cloneSkill(dir, "cloned");
    const deviceDef = loadDevice();
    const { policy } = parsePolicy(readFileSync(join(a.clone, "agentcfg.toml"), "utf8"), []);
    const found = await scanIntake(deviceDef, loadRegistry(policy, process.env), later(), { state: loadState() });
    expect(found.map((c) => c.kind)).toEqual(["nested_repo"]);
    expect(found[0]!.needsYou!.reason_code).toBe("intake_nested_repo");
  });

  slow("a skill on the remote that is missing on disk does not stop render on another device", async () => {
    // Device A pushed the broken shape before the fix: a gitlink instead of a folder.
    const bare = join(root, "remote.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const seed = join(root, "seed");
    git(root, "clone", "-q", bare, seed);
    git(seed, "checkout", "-q", "-B", "main");
    const policy = `[targets]\neverywhere = { repos = "*" }\n\n[[rule]]\ngive = ["skill:cloned", "skill:pr"]\nto = "everywhere"\n`;
    writeFileSync(join(seed, "agentcfg.toml"), policy);
    skillFolder(seed, "pr");
    skillFolder(seed, "cloned");
    git(join(seed, "cloned"), "init", "-q");
    git(join(seed, "cloned"), "add", "-A");
    git(join(seed, "cloned"), "-c", "user.name=u", "-c", "user.email=u@example.com", "commit", "-qm", "upstream");
    writeFileSync(join(seed, ".gitignore"), "");
    git(seed, "add", "-A");
    git(seed, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "-u", "origin", "main");
    expect(git(bare, "ls-tree", "-r", "main")).toMatch(/^160000/m);

    const b = device(root, "b", bare);
    b.use();
    const r = await sync({ scope: "all", quiet: false }, b.deps());
    expect(r.needsYou.map((n) => n.reason_code)).toContain("skill_missing");
    expect(r.stages.render).toBe("done");
    expect(r.stages.commit).toBe("not_run");
    expect(linkTarget(join(b.home, ".agents/skills/pr"))).toBeTruthy();
  });
});
