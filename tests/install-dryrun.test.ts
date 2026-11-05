import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { git } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

describe("install --dry-run", () => {
  it("plans every step and writes nothing", async () => {
    const f = installFixture();
    const head = git(f.bare, "rev-parse", "main");
    const r = await run(["install", f.bare, "--dry-run", "--json"], f.deps);
    const out = JSON.parse(r.stdout) as { status: string; effect: { item: string; state: string }[] };
    expect(out.status).toBe("planned");
    expect(out.effect.map((e) => e.item)).toEqual(expect.arrayContaining([
      "library", "device", "git:post-checkout", "service:sync", "service:watch", "skill:managing-agent-config",
    ]));
    expect(out.effect.every((e) => e.state === "planned")).toBe(true);

    expect(existsSync(join(f.home, "skills"))).toBe(false);
    expect(existsSync(join(f.home, ".config/agentcfg/device.toml"))).toBe(false);
    expect(existsSync(join(f.home, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(f.home, ".codex/hooks.json"))).toBe(false);
    expect(existsSync(join(f.home, ".pi/agent/extensions/agentcfg.js"))).toBe(false);
    expect(existsSync(join(f.home, "code/proj/.git/hooks/post-checkout"))).toBe(false);
    expect(existsSync(join(f.home, "Library/LaunchAgents/com.agentcfg.sync.plist"))).toBe(false);
    expect(f.calls).toEqual([]);
    expect(git(f.bare, "rev-parse", "main")).toBe(head);
  });

  it("still refuses a repo mismatch", async () => {
    const f = installFixture();
    git(f.home, "clone", "-q", f.bare, join(f.home, "skills"));
    const other = join(f.root, "other", "skills.git");
    git(f.root, "init", "-q", "--bare", "-b", "main", other);
    const r = await run(["install", other, "--dry-run"], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("already exists");
  });
});
