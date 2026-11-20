import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { sync } from "../src/sync.js";
import { readJournal } from "../src/journal.js";
import { git } from "./helpers/git.js";
import { setupCli, type Fixture } from "./helpers/cli-fixture.js";

it.each(["pi", "codex"])("capture leaves %s's generated disable stub alone", async (agent) => {
  fx = setupCli(`[mcp.ctx]\ncommand = "ctx"\n[targets]\neverywhere = { repos = "*" }\n[[rule]]\ngive = ["mcp:ctx"]\nto = "everywhere"\n[[rule]]\ndeny = ["mcp:ctx"]\nto = { agents = ["${agent}"], repos = "github.com/acme/billing-worker" }\n`);
  mkdirSync(join(fx.home, ".codex"), { recursive: true });
  writeFileSync(join(fx.home, ".codex/config.toml"), `[projects.${JSON.stringify(fx.billing)}]\ntrust_level = "trusted"\n`);
  await sync({ scope: "all", quiet: false }, fx.deps);
  const before = fx.policy();
  const again = await sync({ scope: "all", quiet: false }, fx.deps);
  expect(again.needsYou.filter((n) => n.reason_code.startsWith("capture_") || n.reason_code === "definition_conflict")).toEqual([]);
  expect(fx.policy()).toBe(before);
}, 30_000);

it("here previews and applies without removing user-scope placements", async () => {
  fx = setupCli('[mcp.ctx]\ncommand = "ctx"\n[targets]\neverywhere = { repos = "*" }\nbilling = { repos = "github.com/acme/billing-worker" }\n[[rule]]\ngive = ["skill:pr", "mcp:ctx"]\nto = "everywhere"\n');
  await sync({ scope: "all", quiet: false }, fx.deps);
  const userLink = join(fx.home, ".agents/skills/pr");
  expect(existsSync(userLink)).toBe(true);
  writeFileSync(join(fx.clone, "agentcfg.toml"), fx.policy() + '\n[[rule]]\ndeny = ["skill:pr", "mcp:ctx"]\nto = "billing"\n');
  git(fx.clone, "commit", "-qam", "deny");
  git(fx.clone, "push", "-q");
  const deps = { ...fx.deps, cwd: fx.billing };
  const preview = JSON.parse((await run(["sync", "--dry-run", "--here", "--json"], deps)).stdout);
  expect(preview.effect.filter((e: { scope: string; after: string }) => e.scope === "user" && e.after === "absent")).toEqual([]);
  const actual = await sync({ scope: "here", quiet: false }, deps);
  expect(existsSync(userLink)).toBe(true);
  expect(actual.changed.filter((c) => c.operation === "unlink" || c.operation === "mcp_remove")).toEqual([]);
}, 30_000);

it("here leaves a Claude-only skill's user-scope fallback to the full sync", async () => {
  fx = setupCli('[targets]\neverywhere = { repos = "*" }\n[[rule]]\ngive = ["skill:pr"]\nto = "everywhere"\n'
    + '[[rule]]\nonly = ["skill:pr"]\nto = { repos = "github.com/acme/billing-worker", agents = ["claude"] }\n');
  mkdirSync(join(fx.billing, ".agents/skills"), { recursive: true });
  mkdirSync(join(fx.billing, ".claude"));
  symlinkSync("../.agents/skills", join(fx.billing, ".claude/skills"));
  const fallback = join(fx.home, ".claude/skills/pr");
  const userSettings = join(fx.home, ".claude/settings.json");
  const offIn = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).skillOverrides : undefined);

  const here = await sync({ scope: "here", quiet: false }, { ...fx.deps, cwd: fx.billing });
  expect(existsSync(fallback)).toBe(false);
  expect(offIn(userSettings)).toBeUndefined();
  expect(here.needsYou.filter((n) => n.reason_code === "no_agent_root")).toEqual([]);

  await sync({ scope: "all", quiet: false }, fx.deps);
  expect(existsSync(fallback)).toBe(true);
  expect(offIn(userSettings)).toEqual({ pr: "off" });
  expect(offIn(join(fx.billing, ".claude/settings.local.json"))).toEqual({ pr: "on" });
}, 30_000);

it("a permitted sync dry run exits zero without needs-you", async () => {
  fx = setupCli('[targets]\neverywhere = { repos = "*" }\n[[rule]]\ngive = ["skill:pr"]\nto = "everywhere"\n');
  const preview = await run(["sync", "--dry-run", "--json"], fx.deps);
  expect(JSON.parse(preview.stdout).needs_you).toEqual([]);
  expect(preview.code).toBe(0);
}, 30_000);

it("an item command journals each actual config change once", async () => {
  fx = setupCli();
  await run(["give", "skill:grill-with-docs", "--agent", "pi", "--repo", "billing", "--yes", "--json"], fx.deps);
  expect(readJournal().filter((e) => e.event === "applied" && e.item === "skill:grill-with-docs" && e.agent === "pi")).toHaveLength(1);
}, 30_000);

let fx: Fixture | undefined;
afterEach(() => fx?.restore());

it("refuses an unenforceable repo deny before writing its policy", async () => {
  fx = setupCli('[mcp.ctx]\ncommand = "ctx"\n[targets]\neverywhere = { repos = "*" }\nbilling = { repos = "github.com/acme/billing-worker" }\n[[rule]]\ngive = ["mcp:ctx"]\nto = "everywhere"\n');
  mkdirSync(join(fx.billing, ".codex"), { recursive: true });
  writeFileSync(join(fx.billing, ".codex/config.toml"), "# team config\n");
  git(fx.billing, "add", "-A");
  git(fx.billing, "commit", "-qm", "team config");
  const before = fx.policy();
  const result = await run(["deny", "mcp:ctx", "--agent", "codex", "--repo", "billing", "--yes", "--json"], fx.deps);
  expect(result.code).toBe(2);
  const output = JSON.parse(result.stdout);
  expect(output.status).toBe("refused");
  expect(output.needs_you.some((n: { reason_code: string }) => n.reason_code === "cannot_enforce")).toBe(true);
  expect(fx.policy()).toBe(before);
}, 30_000);

it("an existing use_plugin rule changes nothing and is noted once", async () => {
  fx = setupCli('[targets]\neverywhere = { repos = "*" }\n[[rule]]\ngive = ["skill:pr"]\nto = "everywhere"\n[[rule]]\nuse_plugin = ["skill:pr"]\nto = "everywhere"\n');
  const out = await sync({ scope: "all", quiet: false }, fx.deps);
  expect(out.unchanged.filter((u) => u.reason_code === "deprecated")).toEqual([expect.objectContaining({ items: ["skill:pr"] })]);
  expect(existsSync(join(fx.billing, ".claude/settings.local.json"))).toBe(false);
  expect(existsSync(join(fx.home, ".claude/skills/pr"))).toBe(true);
}, 30_000);
