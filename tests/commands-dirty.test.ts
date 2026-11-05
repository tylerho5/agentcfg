import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { git } from "./helpers/git.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);

afterEach(() => fx?.restore());

describe("A4: a library skill edit does not park the next command", () => {
  beforeEach(() => {
    fx = setupCli(BASE_POLICY);
  });

  it("commits the SKILL.md that new told the agent to write, then applies the give", async () => {
    expect((await cmd("new", "release-checklist")).code).toBe(0);
    const body = join(fx.clone, "release-checklist", "SKILL.md");
    writeFileSync(body, readFileSync(body, "utf8").replace("Describe what this skill does", "Check every release step"));
    const r = await cmd("give", "skill:to-spec", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain('give = ["skill:to-spec"]');
    expect(git(fx.bare, "show", "main:release-checklist/SKILL.md")).toContain("Check every release step");
    expect(git(fx.clone, "status", "--porcelain")).toBe("");
  });

  it("still refuses a hand edit to agentcfg.toml", async () => {
    writeFileSync(join(fx.clone, "agentcfg.toml"), `${fx.policy()}\n# hand edit\n`);
    const r = await cmd("give", "skill:to-spec", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).needs_you[0].reason_code).toBe("dirty_clone");
  });
});
