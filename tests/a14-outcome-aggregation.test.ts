import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import type { Runner } from "../src/exec.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

// A command renders the whole policy, so its result must carry the config effects that render applied,
// including items the command did not edit, and must not claim a write for a destination that failed.

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
afterEach(() => fx?.restore());

type Row = { item: string; agent: string; scope: string; layer: string; before: string; after: string; state: string };
type Json = { effect: Row[]; needs_you: { reason_code: string; agent?: string; scope?: string }[] };

const EVERYWHERE = BASE_POLICY
  .replace('[[rule]]\ngive = ["mcp:datadog"]\nto   = "side-project"', '[[rule]]\ngive = ["mcp:datadog"]\nto   = "everywhere"')
  .replace('\n[[rule]]\nonly = ["mcp:datadog"]\nto   = "pi-only"\n', '\n');

const PENDING = `${EVERYWHERE}\n[mcp.alpha]\ncommand = "alpha"\n\n[mcp.beta]\ncommand = "beta"\n\n[[rule]]\ngive = ["mcp:beta"]\nto   = "everywhere"\n`;

const journal = () => {
  const file = join(fx.home, ".config", "agentcfg", "journal.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string; item: string; agent: string; scope: string });
};

const claudeExceptBeta: Runner = async (file, args) => {
  if (file === "claude" && args[0] === "mcp" && args[1] === "add-json" && String(args[4]).includes("beta")) {
    return { status: 42, stdout: "", stderr: "boom" };
  }
  return { status: 0, stdout: "", stderr: "" };
};

describe("A14: a command reports the config its render applied, once", () => {
  beforeEach(() => {
    fx = setupCli(PENDING);
  });

  it("keeps the applied config effects of items the command did not edit", async () => {
    // The policy still has mcp:beta and mcp:datadog to render; this give only edits mcp:alpha.
    const r = await cmd("give", "mcp:alpha", "--agent", "claude", "--yes", "--json");
    const out = JSON.parse(r.stdout) as Json;
    const applied = out.effect.filter((e) => e.layer === "config" && e.state === "applied");

    expect(applied).toContainEqual(expect.objectContaining({ item: "mcp:alpha", agent: "claude", before: "absent", after: "enabled" }));
    expect(applied).toContainEqual(expect.objectContaining({ item: "mcp:beta", agent: "pi", before: "absent", after: "enabled" }));
    expect(applied).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "codex", before: "absent", after: "enabled" }));

    const keys = applied.map((e) => `${e.item}|${e.agent}|${e.scope}`);
    expect(new Set(keys).size).toBe(keys.length);

    const events = journal().filter((e) => e.event === "applied");
    const once = (item: string, agent: string) => events.filter((e) => e.item === item && e.agent === agent).length;
    expect(once("mcp:beta", "pi")).toBe(1);
    expect(once("mcp:datadog", "codex")).toBe(1);

    // A restart request is only meaningful when the result shows the config it refers to.
    for (const n of out.needs_you.filter((x) => x.reason_code === "restart_required")) {
      expect(applied.some((e) => e.agent === n.agent && e.scope === n.scope)).toBe(true);
    }
  }, 30_000);

  it("does not turn a conflict observation into an applied config effect", async () => {
    expect([0, 1]).toContain((await cmd("deny", "mcp:datadog", "--agent", "pi", "--yes")).code);
    // Pi then holds its own definition of datadog, so giving it back can only report a conflict.
    mkdirSync(join(fx.home, ".pi/agent"), { recursive: true });
    writeFileSync(join(fx.home, ".pi/agent/mcp-adapter.json"), JSON.stringify({ mcpServers: { datadog: { command: "python" } } }));
    const seen = journal().length;

    const r = await cmd("revoke", "mcp:datadog", "--agent", "pi", "--yes", "--json");
    const out = JSON.parse(r.stdout) as Json;
    const row = out.effect.find((e) => e.item === "mcp:datadog" && e.agent === "pi" && e.layer === "config");

    expect(out.needs_you.map((n) => n.reason_code)).toContain("definition_conflict");
    expect(row).toBeDefined();
    expect(row!.state).toBe("unchanged");
    expect(row!.before).toBe(row!.after);
    expect(journal().slice(seen).filter((e) => e.event === "applied" && e.item === "mcp:datadog" && e.agent === "pi")).toEqual([]);
  }, 30_000);

  it("does not report an applied config effect for a failed destination", async () => {
    const r = await run(["give", "mcp:alpha", "--agent", "claude", "--yes", "--json"], { ...fx.deps, run: claudeExceptBeta });
    const out = JSON.parse(r.stdout) as Json;

    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:alpha", agent: "claude", layer: "config", state: "applied" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:beta", agent: "pi", layer: "config", state: "applied" }));
    expect(out.effect.some((e) => e.item === "mcp:beta" && e.agent === "claude" && e.layer === "config" && e.state === "applied")).toBe(false);
    expect(out.needs_you.map((n) => n.reason_code)).toContain("mcp_failed");
    expect(journal().filter((e) => e.event === "applied" && e.item === "mcp:beta" && e.agent === "claude")).toEqual([]);
  }, 30_000);
});

describe("A14: a run that returned before the check does not claim a clean result", () => {
  type SyncJson = { status: string; unchanged: { reason_code: string }[]; needs_you: { reason_code: string }[] };

  it("stops claiming every checked config matches when the policy did not parse", async () => {
    // An unknown target fails the parse, so no link, override or MCP check ran.
    fx = setupCli(`${BASE_POLICY}\n[[rule]]\ngive = ["skill:pr"]\nto   = "nowhere"\n`);
    const r = await cmd("sync", "--json");
    const out = JSON.parse(r.stdout) as SyncJson;

    expect(r.code).toBe(1);
    expect(out.needs_you.map((n) => n.reason_code)).toContain("policy_invalid");
    expect(out.unchanged.map((u) => u.reason_code)).not.toContain("in_sync");
    expect(r.stdout).not.toContain("All checked configs match");
  }, 30_000);

  it("keeps the claim when the run checked every destination", async () => {
    fx = setupCli(BASE_POLICY);
    await cmd("sync", "--json");
    const r = await cmd("sync", "--json");
    const out = JSON.parse(r.stdout) as SyncJson;

    expect(r.code).toBe(0);
    expect(out.needs_you).toEqual([]);
    expect(out.unchanged.map((u) => u.reason_code)).toContain("in_sync");
  }, 30_000);
});

describe("A14: a dry run mutates nothing", () => {
  beforeEach(() => {
    fx = setupCli(PENDING);
  });

  it("writes no policy, native config or journal for a permitted preview", async () => {
    const before = fx.policy();
    const r = await cmd("give", "mcp:alpha", "--agent", "claude", "--repo", "billing-worker", "--dry-run", "--json");

    expect(r.code).toBe(0);
    expect(fx.policy()).toBe(before);
    expect(existsSync(join(fx.home, ".claude.json"))).toBe(false);
    expect(existsSync(join(fx.home, ".pi/agent/mcp-adapter.json"))).toBe(false);
    expect(existsSync(join(fx.home, ".config/agentcfg/journal.jsonl"))).toBe(false);
  }, 30_000);
});
