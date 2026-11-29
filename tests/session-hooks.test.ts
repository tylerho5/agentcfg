import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtinAgents } from "../src/agents/registry.js";
import { legacyPiExtension, removeSessionHooks } from "../src/hooks/session.js";
import { installDevice } from "../src/install.js";
import { loadState } from "../src/state.js";
import { git } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
let home: string;
beforeEach(() => {
  saved = saveEnv();
  home = installFixture().home;
});
afterEach(() => restoreEnv(saved));

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const oldCommand = (agent: string) => `"/usr/bin/node" -e "import(require('url').pathToFileURL(process.argv[1]).href).catch(()=>{})" "/opt/a/cli.js" hook ${agent}`;
const ourGroup = (agent: string) => ({ matcher: "startup", hooks: [{ type: "command", command: oldCommand(agent), async: true, timeout: 2 }] });

describe("removing the session hooks an earlier build wrote", () => {
  it.each([
    ["claude", ".claude/settings.json"],
    ["codex", ".codex/hooks.json"],
  ])("takes agentcfg's SessionStart group out of %s and keeps the rest", async (agent, rel) => {
    const file = join(home, rel);
    const theirs = { matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] };
    const pre = [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }];
    write(file, `${JSON.stringify({ model: "opus", hooks: { PreToolUse: pre, SessionStart: [theirs, ourGroup(agent)] } }, null, 2)}\n`);

    const r = await removeSessionHooks(builtinAgents(process.env), loadState());
    expect(r.changed.map((c) => c.item)).toEqual([`${agent}:SessionStart`]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ model: "opus", hooks: { PreToolUse: pre, SessionStart: [theirs] } });
    expect((await removeSessionHooks(builtinAgents(process.env), loadState())).changed).toEqual([]);
  });

  it("drops the hooks table it leaves empty, and only agentcfg's handler from a group it shares", async () => {
    const claude = join(home, ".claude/settings.json");
    write(claude, `${JSON.stringify({ model: "opus", hooks: { SessionStart: [ourGroup("claude")] } }, null, 2)}\n`);
    const codex = join(home, ".codex/hooks.json");
    const shared = { matcher: "startup", hooks: [{ type: "command", command: "echo mine" }, ourGroup("codex").hooks[0]] };
    write(codex, `${JSON.stringify({ hooks: { SessionStart: [shared] } }, null, 2)}\n`);

    await removeSessionHooks(builtinAgents(process.env), loadState());
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({ model: "opus" });
    expect(JSON.parse(readFileSync(codex, "utf8")).hooks.SessionStart).toEqual([{ matcher: "startup", hooks: [{ type: "command", command: "echo mine" }] }]);
  });

  it("removes Antigravity's agentcfg entry and keeps the user's hooks", async () => {
    const file = join(home, ".gemini/config/hooks.json");
    const theirs = { PreToolUse: [{ matcher: "run_command", hooks: [{ command: "./guard.sh" }] }] };
    write(file, `${JSON.stringify({ "safety-gate": theirs, agentcfg: { SessionStart: [{ type: "command", command: oldCommand("antigravity") }] } }, null, 2)}\n`);
    const r = await removeSessionHooks(builtinAgents(process.env), loadState());
    expect(r.changed.map((c) => c.item)).toEqual(["antigravity:SessionStart"]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "safety-gate": theirs });
  });

  it("deletes an unedited Pi extension and keeps an edited one, reporting it only when asked", async () => {
    const file = join(home, ".pi/agent/extensions/agentcfg.js");
    write(file, legacyPiExtension({ node: "/usr/bin/node", cli: "/opt/a/cli.js" }));
    expect((await removeSessionHooks(builtinAgents(process.env), loadState())).changed.map((c) => c.item)).toEqual(["pi:session_start"]);
    expect(existsSync(file)).toBe(false);

    write(file, `${legacyPiExtension({ node: "/usr/bin/node", cli: "/opt/a/cli.js" })}// mine\n`);
    expect(await removeSessionHooks(builtinAgents(process.env), loadState())).toMatchObject({ changed: [], needsYou: [] });
    const asked = await removeSessionHooks(builtinAgents(process.env), loadState(), true);
    expect(asked.needsYou.map((n) => n.reason_code)).toEqual(["agent_hook_edited"]);
    expect(existsSync(file)).toBe(true);
  });

  const trackFile = (file: string) => {
    const dir = dirname(file);
    git(dir, "init", "-q");
    git(dir, "add", "settings.json");
    git(dir, "commit", "-q", "-m", "track");
  };

  it("leaves a tracked file with no agentcfg hook alone and reports nothing", async () => {
    const file = join(home, ".claude/settings.json");
    write(file, `${JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }, null, 2)}\n`);
    trackFile(file);
    expect(await removeSessionHooks(builtinAgents(process.env), loadState())).toMatchObject({ changed: [], needsYou: [] });
  });

  it("skips an unparseable file quietly on sync and reports it on install", async () => {
    write(join(home, ".claude/settings.json"), "{ not json");
    expect(await removeSessionHooks(builtinAgents(process.env), loadState())).toMatchObject({ changed: [], needsYou: [] });
    const asked = await removeSessionHooks(builtinAgents(process.env), loadState(), true);
    expect(asked.needsYou.map((n) => n.reason_code)).toEqual(["agent_hook_failed"]);
  });

  it("reports a tracked file that holds an agentcfg hook", async () => {
    const file = join(home, ".claude/settings.json");
    write(file, `${JSON.stringify({ hooks: { SessionStart: [ourGroup("claude")] } }, null, 2)}\n`);
    trackFile(file);
    const r = await removeSessionHooks(builtinAgents(process.env), loadState());
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["agent_hook_failed"]);
  });

  it("does not rewrite a file whose only SessionStart group is the user's own empty one", async () => {
    const file = join(home, ".claude/settings.json");
    const text = `${JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [] }] } })}\n`;
    write(file, text);
    expect(await removeSessionHooks(builtinAgents(process.env), loadState())).toMatchObject({ changed: [], needsYou: [] });
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("install removes the old hooks and writes none", async () => {
    const f = installFixture();
    write(join(f.home, ".claude/settings.json"), `${JSON.stringify({ hooks: { SessionStart: [ourGroup("claude")] } }, null, 2)}\n`);
    write(join(f.home, ".pi/agent/extensions/agentcfg.js"), legacyPiExtension({ node: "/usr/bin/node", cli: "/opt/a/cli.js" }));
    const r = await installDevice({ repoUrl: f.bare }, f.deps);
    expect(r.changed.map((c) => c.item)).toEqual(expect.arrayContaining(["claude:SessionStart", "pi:session_start"]));
    expect(readFileSync(join(f.home, ".claude/settings.json"), "utf8")).not.toContain("SessionStart");
    expect(existsSync(join(f.home, ".pi/agent/extensions/agentcfg.js"))).toBe(false);
    expect(existsSync(join(f.home, ".codex/hooks.json"))).toBe(false);
    expect(existsSync(join(f.home, ".gemini/config/hooks.json"))).toBe(false);
  }, 30_000);
});
