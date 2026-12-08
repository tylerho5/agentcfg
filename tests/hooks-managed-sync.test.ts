import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listHooks, listLibrary } from "../src/device.js";
import { status } from "../src/status.js";
import { inspectSkillEdits, sync, type SyncDeps } from "../src/sync.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
afterEach(() => fx?.restore());

const HOOK = (agents: string) => `
[hook.github-outage]
event   = "after_tool"
tools   = ["shell"]
command = "node"
args    = ["{library}/hooks/github-outage/hook.mjs"]
agents  = ${agents}
`;
const SCRIPT = "process.stdin.resume();\n";
const launch = { node: "/usr/bin/node", cli: "/opt/agentcfg/dist/cli.js" };
const deps = (): SyncDeps => ({ ...fx.deps, launch });
const full = () => sync({ scope: "all", quiet: true }, deps());
const hookItems = (r: { changed: { item: string; summary: string }[] }) => r.changed.filter((c) => c.item === "hook:github-outage");

describe("managed hooks in a full sync", () => {
  it("renders into the agents in reach, writes nothing the second time, and follows a policy change", async () => {
    fx = setupCli(`${BASE_POLICY}${HOOK('["claude", "codex"]')}`, { "hooks/github-outage/hook.mjs": SCRIPT });
    const claude = join(fx.home, ".claude/settings.json");
    const codex = join(fx.home, ".codex/hooks.json");

    const first = await full();
    expect(first.needsYou.filter((n) => n.reason_code.startsWith("agent_hook") || n.reason_code.startsWith("codex_hook"))).toEqual([]);
    expect(hookItems(first).map((c) => c.summary)).toEqual([`Added the hook:github-outage hook to ${claude}`, `Added the hook:github-outage hook to ${codex}`]);
    const command = (JSON.parse(readFileSync(claude, "utf8")) as any).hooks.PostToolUse[0].hooks[0].command as string;
    expect(command).toContain(`"/opt/agentcfg/dist/hook-run.js" claude github-outage`);
    expect(command).toContain(`"/usr/bin/node" "${join(fx.clone, "hooks/github-outage/hook.mjs").replace(/\\/g, "/")}"`);
    expect(existsSync(join(fx.home, ".codex/config.toml"))).toBe(true);

    expect(hookItems(await full())).toEqual([]);
    const seen = await status(deps());
    expect(seen.effect.filter((e) => e.item === "hook:github-outage").map((e) => e.agent).sort()).toEqual(["claude", "codex"]);
    expect(seen.needsYou.filter((n) => /hook/.test(n.reason_code))).toEqual([]);

    // codex leaves the hook's reach: its entry and its trust record come out, claude's stays
    writeFileSync(join(fx.clone, "agentcfg.toml"), `${BASE_POLICY}${HOOK('["claude"]')}`);
    const trimmed = await full();
    expect(hookItems(trimmed).map((c) => c.summary)).toEqual([`Removed the hook:github-outage hook from ${codex}`]);
    expect(JSON.parse(readFileSync(codex, "utf8"))).toEqual({});
    expect(readFileSync(join(fx.home, ".codex/config.toml"), "utf8")).not.toContain("hooks.state");
    expect(readFileSync(claude, "utf8")).toContain("github-outage");
  }, 120_000);

  it("leaves the user-level files alone in a sync that is not full", async () => {
    fx = setupCli(`${BASE_POLICY}${HOOK('["claude"]')}`, { "hooks/github-outage/hook.mjs": SCRIPT });
    await sync({ scope: "here", quiet: true }, deps());
    expect(existsSync(join(fx.home, ".claude/settings.json"))).toBe(false);
  }, 120_000);

  it("status reports a hook that a sync would write", async () => {
    fx = setupCli(`${BASE_POLICY}${HOOK('["claude"]')}`, { "hooks/github-outage/hook.mjs": SCRIPT });
    const r = await status(deps());
    expect(r.effect.find((e) => e.item === "hook:github-outage")).toMatchObject({ agent: "claude", before: "absent", state: "unchanged" });
    expect(existsSync(join(fx.home, ".claude/settings.json"))).toBe(false);
  }, 120_000);
});

describe("the library's hooks folder", () => {
  it("is not a skill, and an edit to a hook script commits like an edit to a skill", async () => {
    fx = setupCli(`${BASE_POLICY}${HOOK('["claude"]')}`, { "hooks/github-outage/hook.mjs": SCRIPT });
    expect([...listLibrary(fx.clone).keys()]).not.toContain("hooks");
    expect([...listHooks(fx.clone).keys()]).toEqual(["github-outage"]);
    appendFileSync(join(fx.clone, "hooks/github-outage/hook.mjs"), "// edit\n");
    const scan = await inspectSkillEdits(fx.clone, new Date(Date.now() + 11 * 60_000), true);
    expect(scan).toMatchObject({ kind: "ready", items: ["hook:github-outage"] });
  }, 120_000);
});
