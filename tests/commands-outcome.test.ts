import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { BASE_POLICY, failingClaude, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
type Json = {
  status: string; effect: { item: string; agent: string; scope: string; layer: string; after: string; state: string }[];
  changed: { operation: string; item: string }[];
  unchanged: { items: string[]; reason_code: string }[];
  needs_you: { reason_code: string; action: string; agent?: string; scope?: string }[]; next: string[];
};
const json = (text: string) => JSON.parse(text) as Json;

afterEach(() => fx?.restore());

const PLAIN_SERVER = BASE_POLICY
  .replace('[[rule]]\ngive = ["mcp:datadog"]\nto   = "side-project"', '[[rule]]\ngive = ["mcp:datadog"]\nto   = "everywhere"')
  .replace('\n[[rule]]\nonly = ["mcp:datadog"]\nto   = "pi-only"\n', '\n');

const EXA = `${BASE_POLICY}\n[mcp.exa]\ncommand = "exa-mcp"\n`;

describe("A3: a failed destination is unchanged, not an applied config effect", () => {
  beforeEach(() => {
    fx = setupCli(EXA);
  });

  it("keeps the effect unchanged, carries mcp_failed, and journals nothing applied", async () => {
    const r = await run(["give", "mcp:exa", "--agent", "claude", "--repo", "billing-worker", "--yes", "--json"], { ...fx.deps, run: failingClaude("mcp add-json") });
    expect(r.code).toBe(1);
    const out = json(r.stdout);
    const rows = out.effect.filter((e) => e.item === "mcp:exa" && e.layer === "config");
    expect(rows).toContainEqual(expect.objectContaining({ agent: "claude", before: "absent", after: "absent", state: "unchanged" }));
    expect(rows.some((e) => e.state === "applied" && e.after === "enabled")).toBe(false);
    expect(out.needs_you.map((n) => n.reason_code)).toContain("mcp_failed");
    const journal = (() => { try { return readFileSync(join(fx.home, ".config", "agentcfg", "journal.jsonl"), "utf8"); } catch { return ""; } })();
    const events = journal.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(events.filter((e) => e.event === "applied" && e.item === "mcp:exa")).toEqual([]);
  });
});

it("reports pending config writes rendered during an explicit adoption", async () => {
  fx = setupCli(PLAIN_SERVER);
  const skill = join(fx.home, "incoming-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: incoming-skill\ndescription: Test\n---\nTest\n");

  const r = await cmd("adopt", skill, "--json");
  const out = json(r.stdout);
  const journal = readFileSync(join(fx.home, ".config", "agentcfg", "journal.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  expect(journal).toContainEqual(expect.objectContaining({ event: "applied", item: "mcp:datadog", layer: "config" }));
  expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", layer: "config", state: "applied" }));
}, 120_000);

it("journals the source row an explicit adoption reports", async () => {
  fx = setupCli(PLAIN_SERVER);
  const skill = join(fx.home, ".claude/skills/incoming-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: incoming-skill\ndescription: Test\n---\nTest\n");

  const out = json((await cmd("adopt", skill, "--json")).stdout);
  const journal = readFileSync(join(fx.home, ".config", "agentcfg", "journal.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const rows = (rs: { item: string; agent: string; layer: string; state: string }[]) =>
    rs.filter((e) => e.item === "skill:incoming-skill" && e.state !== "unchanged").map((e) => `${e.layer}|${e.agent}`).sort();
  expect(rows(out.effect)).toContain("source|claude");
  expect(journal.filter((e) => e.item === "skill:incoming-skill").map((e) => `${e.layer}|${e.agent}`).sort()).toEqual(rows(out.effect));
}, 120_000);

describe("A5: a sync conflict keeps exit 3 through a wrapping command", () => {
  beforeEach(() => {
    fx = setupCli(PLAIN_SERVER);
    const dir = join(fx.home, ".pi/agent");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mcp-adapter.json"), JSON.stringify({ mcpServers: { datadog: { command: "python" } } }));
  });

  it("returns conflict with the command's own change kept", async () => {
    const r = await cmd("new", "definition-conflict-only", "--json");
    expect(r.code).toBe(3);
    const out = json(r.stdout);
    expect(out.status).toBe("conflict");
    expect(out.changed.map((c) => c.operation)).toContain("new");
    expect(out.needs_you.map((n) => n.reason_code)).toContain("definition_conflict");
    expect(fx.remotePolicy()).toContain("definition-conflict-only");
  });
});

describe("A6: an MCP change for an agent that does not reload live asks for a restart", () => {
  beforeEach(async () => {
    fx = setupCli(PLAIN_SERVER);
    await cmd("sync");
  });

  it("reports restart_required for Codex and names the next step", async () => {
    const r = await cmd("deny", "mcp:datadog", "--agent", "codex", "--yes", "--json");
    expect(r.code).toBe(1);
    const out = json(r.stdout);
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "codex", layer: "config", after: "absent", state: "applied" }));
    const restart = out.needs_you.find((n) => n.reason_code === "restart_required");
    expect(restart).toBeDefined();
    expect(restart!.agent).toBe("codex");
    expect(restart!.action).toBe("Restart Codex.");
    expect(restart!.scope).toBe("user");
    expect(out.next[0]).toContain("Restart Codex");
    expect(out.next[0]).toContain("check its MCP list");
  });

  it("leaves Claude alone, because it reloads live", async () => {
    const r = await cmd("deny", "mcp:datadog", "--agent", "claude", "--yes", "--json");
    expect(json(r.stdout).needs_you.some((n) => n.reason_code === "restart_required")).toBe(false);
  });
});

describe("A12: JSON unchanged items use agent ids", () => {
  beforeEach(() => {
    fx = setupCli(PLAIN_SERVER);
  });

  it("reports agent:<id> rather than a display label", async () => {
    const r = await cmd("give", "skill:grill-with-docs", "--agent", "claude", "--repo", "billing-worker", "--json");
    const out = json(r.stdout);
    const other = out.unchanged.find((u) => u.reason_code === "not_targeted");
    expect(other).toBeDefined();
    expect(other!.items).toEqual(["agent:codex", "agent:pi"]);
  });
});
