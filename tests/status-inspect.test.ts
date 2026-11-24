import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";
import { git } from "./helpers/git.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
type Json = {
  status: string; effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string }[];
  unchanged: { items: string[]; reason_code: string; reason: string }[]; needs_you: { reason_code: string; action: string }[];
};
const json = (text: string) => JSON.parse(text) as Json;

afterEach(() => fx?.restore());

const EVERYWHERE_SERVER = BASE_POLICY.replace('agents  = ["pi"]\nrepos   = ["side-project"]\n', "");

describe("A7: status lists what it checked", () => {
  beforeEach(() => {
    fx = setupCli(EVERYWHERE_SERVER);
  });

  it("reports an unchanged effect per rendered link, override and server", async () => {
    expect((await cmd("sync")).code).toBe(0);
    const r = await cmd("status", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.status).toBe("no_change");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:pr", agent: "claude", scope: "user", layer: "config", before: "linked", after: "linked" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "claude", scope: "user", layer: "config", before: "enabled", after: "enabled" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "codex", scope: "user", layer: "config" }));
    expect(r.stdout).not.toContain("Effect: None.");
  });
});

describe("A9: status reports an entry that exceeds an [external] control", () => {
  const plugin = `
[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:executing-plans"]
control  = "none"
`;
  beforeEach(() => {
    fx = setupCli(BASE_POLICY.replace("[skills]\n", '[skills]\n"org-skills:executing-plans" = { agents = [] }\n'), { "devices/macbook.toml": plugin });
  });

  it("names the policy entry and the [external] entry instead of reporting every config in sync", async () => {
    const r = await cmd("status", "--json");
    expect(r.code).toBe(1);
    const out = json(r.stdout);
    const n = out.needs_you.find((x) => x.reason_code === "external_read_only");
    expect(n).toBeDefined();
    expect(n!.action).toContain('agentcfg.toml skills."org-skills:executing-plans" asks to limit skill:org-skills:executing-plans');
    expect(n!.action).toContain('[external."plugin:org-skills"] in devices/macbook.toml');
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:org-skills:executing-plans", layer: "external" }));
  });
});

describe("status reports a policy that fmt would change", () => {
  beforeEach(() => {
    fx = setupCli("[skills]\nto-spec = {}\npr  = {}\n");
  });

  it("until fmt sorts it", async () => {
    const unformatted = async () => json((await cmd("status", "--json")).stdout).unchanged.filter((u) => u.reason_code === "policy_unformatted");
    expect(await unformatted()).toHaveLength(1);
    expect((await cmd("fmt", "--yes")).code).toBeLessThan(2);
    expect(fx.remotePolicy()).toMatch(/^pr  = \{\}\nto-spec = \{\}$/m);
    expect(await unformatted()).toEqual([]);
  }, 120_000);
});

describe("status plans links the way sync does", () => {
  it("keeps the user-scope fallback of a Claude-only skill whose checkout is only recorded as seen", async () => {
    fx = setupCli('[skills]\npr = { agents = ["claude"], repos = ["github.com/acme/app"] }\n');
    const dir = join(fx.home, "work", "app");
    mkdirSync(join(dir, ".agents/skills"), { recursive: true });
    mkdirSync(join(dir, ".claude"));
    symlinkSync("../.agents/skills", join(dir, ".claude/skills"));
    git(dir, "init", "-q", "-b", "main");
    git(dir, "remote", "add", "origin", "git@github.com:acme/app.git");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    await cmd("sync");
    expect(existsSync(join(fx.home, ".claude/skills/pr"))).toBe(true);
    const out = json((await cmd("status", "--json")).stdout);
    expect(out.unchanged.filter((u) => u.reason_code === "config_drift")).toEqual([]);
  }, 60_000);
});

describe("status reports the needs-you items that sync builds from intake and capture", () => {
  const codes = (text: string) => json(text).needs_you.map((n) => n.reason_code);
  // A checkout outside search_roots that only the seen list records, which both commands scan.
  const seenCheckout = async () => {
    const dir = join(fx.home, "work", "app");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "remote", "add", "origin", "git@github.com:acme/app.git");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    return dir;
  };

  it("reports an untracked repo skill as personal_or_team", async () => {
    fx = setupCli(EVERYWHERE_SERVER);
    const dir = await seenCheckout();
    mkdirSync(join(dir, ".claude/skills/local"), { recursive: true });
    writeFileSync(join(dir, ".claude/skills/local/SKILL.md"), "---\nname: local\ndescription: test\n---\n");
    expect(codes((await cmd("sync", "--json")).stdout)).toContain("personal_or_team");
    expect(codes((await cmd("status", "--json")).stdout)).toContain("personal_or_team");
  }, 60_000);

  it("reports a credential in a repo MCP definition as capture_secret_inline, without the value", async () => {
    fx = setupCli(EVERYWHERE_SERVER);
    const dir = await seenCheckout();
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { remote: { command: "npx", args: ["srv", "--token=TOKEN123"] } } }));
    expect(codes((await cmd("sync", "--json")).stdout)).toContain("capture_secret_inline");
    const r = await cmd("status", "--json");
    expect(codes(r.stdout)).toContain("capture_secret_inline");
    expect(r.stdout).not.toContain("TOKEN123");
  }, 60_000);
});
