import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { builtinAgents } from "../src/agents/registry.js";
import { codexHookHash } from "../src/hooks/managed/codex-trust.js";
import { DIALECTS } from "../src/hooks/managed/dialects.js";
import { expandHookValue, hookCommand, renderManagedHooks, type HooksCtx } from "../src/hooks/managed/render.js";
import { parsePolicy } from "../src/policy/parse.js";
import type { State } from "../src/state.js";
import { git } from "./helpers/git.js";
import { restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
let home: string;
let state: State;
const launch = { node: "/usr/bin/node", cli: "/opt/agentcfg/dist/cli.js" };

beforeEach(() => {
  saved = saveEnv();
  home = mkdtempSync(join(tmpdir(), "agentcfg-hooks-"));
  delete process.env.CLAUDE_CONFIG_DIR;
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent") });
  state = { file: join(home, "owned.json"), links: {}, keys: {}, hashes: {} };
});
afterEach(() => {
  restoreEnv(saved);
  rmSync(home, { recursive: true, force: true });
});

const HOOK = (agents = '["claude", "codex", "pi", "antigravity"]') => `[hook.github-outage]
event   = "after_tool"
tools   = ["shell", "mcp"]
command = "node"
args    = ["{library}/hooks/github-outage/hook.mjs"]
agents  = ${agents}
`;

const ctx = (policyText: string, extra: Partial<HooksCtx> = {}): HooksCtx => {
  const { policy, errors } = parsePolicy(policyText, []);
  expect(errors).toEqual([]);
  return {
    policy, registry: builtinAgents(process.env), agents: ["claude", "codex", "pi", "antigravity"], state, launch, library: "/lib/skills",
    platform: "linux", home, ...extra,
  };
};

const write = (rel: string, text: string) => {
  const file = join(home, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;

const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh", timeout: 5 }] };
const RUNNER = 'hook-run.js"';

interface Case {
  agent: string;
  file: string;
  seed: string;
  // ours and the foreign entry, as found in the file after a render
  ours: (doc: Record<string, any>) => unknown[];
  theirs: (doc: Record<string, any>) => unknown;
}

const CASES: Case[] = [
  {
    agent: "claude", file: ".claude/settings.json",
    seed: `${JSON.stringify({ model: "opus", hooks: { PostToolUse: [foreign], PreToolUse: [foreign] } }, null, 2)}\n`,
    ours: (d) => [...(d.hooks?.PostToolUse ?? []), ...(d.hooks?.PostToolUseFailure ?? [])].filter((g: any) => g.hooks[0].command.includes(RUNNER)),
    theirs: (d) => d.hooks.PostToolUse.find((g: any) => !g.hooks[0].command.includes(RUNNER)),
  },
  {
    agent: "codex", file: ".codex/hooks.json",
    seed: `${JSON.stringify({ hooks: { PostToolUse: [foreign] } }, null, 2)}\n`,
    ours: (d) => (d.hooks?.PostToolUse ?? []).filter((g: any) => g.hooks[0].command.includes(RUNNER)),
    theirs: (d) => d.hooks.PostToolUse.find((g: any) => !g.hooks[0].command.includes(RUNNER)),
  },
  {
    agent: "antigravity", file: ".gemini/config/hooks.json",
    seed: `${JSON.stringify({ "safety-gate": { PreToolUse: [foreign] } }, null, 2)}\n`,
    ours: (d) => (d["agentcfg-hook-github-outage"] ? d["agentcfg-hook-github-outage"].PostToolUse : []),
    theirs: (d) => d["safety-gate"],
  },
];

describe("rendering a managed hook into an agent's file", () => {
  it.each(CASES)("$agent: writes the entry beside a foreign one, writes nothing the second time, and takes only its own out", async (c) => {
    const file = write(c.file, c.seed);
    const kept = c.theirs(json(file));

    const first = await renderManagedHooks(ctx(HOOK()));
    expect(first.needsYou).toEqual([]);
    expect(first.changed.map((x) => x.item)).toContain("hook:github-outage");
    const doc = json(file);
    expect(c.ours(doc)).toHaveLength(c.agent === "claude" ? 2 : 1);
    expect(c.theirs(doc)).toEqual(kept);
    const command = (c.ours(doc)[0] as any).hooks[0].command as string;
    expect(command).toBe(`"/usr/bin/node" "/opt/agentcfg/dist/hook-run.js" ${c.agent} github-outage --timeout 10 --tools shell,mcp -- "/usr/bin/node" "/lib/skills/hooks/github-outage/hook.mjs"`);
    expect(Object.keys(state.keys).filter((k) => k.startsWith(`hook:${c.agent}:github-outage:`))).toHaveLength(1);

    const text = readFileSync(file, "utf8");
    const second = await renderManagedHooks(ctx(HOOK()));
    expect(second.changed).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(text);

    const gone = await renderManagedHooks(ctx(HOOK('["pi"]')));
    expect(gone.changed.filter((x) => x.summary.includes(file)).map((x) => x.summary)).toEqual([`Removed the hook:github-outage hook from ${file}`]);
    const after = json(file);
    expect(c.ours(after)).toEqual([]);
    expect(c.theirs(after)).toEqual(kept);
    expect(Object.keys(state.keys).filter((k) => k.startsWith(`hook:${c.agent}:`))).toEqual([]);
  });

  it("claude: fires on a failed tool call too, and codex on the one event", async () => {
    const claude = write(".claude/settings.json", "{}\n");
    const codex = write(".codex/hooks.json", "{}\n");
    await renderManagedHooks(ctx(HOOK()));
    expect(Object.keys(json(claude).hooks).sort()).toEqual(["PostToolUse", "PostToolUseFailure"]);
    expect(json(claude).hooks.PostToolUse[0].matcher).toBe("^(?:Bash|PowerShell|mcp__.*)$");
    expect(json(codex).hooks.PostToolUse[0].matcher).toBe("^(?:Bash|mcp__.*)$");
    expect(Object.keys(json(codex).hooks)).toEqual(["PostToolUse"]);
  });

  it("antigravity: leaves out a hook whose tools it has none of", async () => {
    const file = write(".gemini/config/hooks.json", "{}\n");
    await renderManagedHooks(ctx(`${HOOK('["antigravity"]').replace('["shell", "mcp"]', '["mcp"]')}`));
    expect(json(file)).toEqual({});
  });

  it("creates the file, and removes an entry for a hook the policy no longer has", async () => {
    const file = join(home, ".claude/settings.json");
    await renderManagedHooks(ctx(HOOK()));
    expect(existsSync(file)).toBe(true);
    const gone = await renderManagedHooks(ctx(""));
    expect(gone.changed.map((x) => x.item)).toContain("hook:github-outage");
    expect(json(file)).toEqual({});
  });

  it("refuses a tracked or unparseable file and says what to do", async () => {
    const bad = write(".claude/settings.json", "{ not json");
    const tracked = write(".codex/hooks.json", "{}\n");
    git(dirname(tracked), "init", "-q");
    git(dirname(tracked), "add", "hooks.json");
    git(dirname(tracked), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "track");
    const r = await renderManagedHooks(ctx(HOOK()));
    expect(r.needsYou.filter((n) => n.reason_code === "agent_hook_failed").map((n) => n.agent).sort()).toEqual(["claude", "codex"]);
    expect(readFileSync(bad, "utf8")).toBe("{ not json");
    expect(readFileSync(tracked, "utf8")).toBe("{}\n");
  });

  it("plans without writing when asked", async () => {
    const file = write(".claude/settings.json", "{}\n");
    const r = await renderManagedHooks(ctx(HOOK(), { dryRun: true }));
    expect(r.outcomes.filter((o) => o.agent === "claude")).toMatchObject([{ kind: "added" }]);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(state.keys).toEqual({});
  });
});

describe("Pi's generated extension", () => {
  const dir = () => join(home, ".pi/agent/extensions");
  const file = () => join(dir(), "agentcfg-hook-github-outage.js");

  it("is written beside the user's own extensions, rewritten only while unedited, and removed with the hook", async () => {
    const mine = write(".pi/agent/extensions/mine.js", "export default function () {}\n");
    const r = await renderManagedHooks(ctx(HOOK()));
    expect(r.needsYou).toEqual([]);
    expect(readFileSync(file(), "utf8").startsWith('// Written by agentcfg for hook "github-outage"')).toBe(true);
    expect(readFileSync(mine, "utf8")).toBe("export default function () {}\n");
    const text = readFileSync(file(), "utf8");
    expect((await renderManagedHooks(ctx(HOOK()))).changed).toEqual([]);

    writeFileSync(file(), `${text}// mine\n`);
    const edited = await renderManagedHooks(ctx(HOOK('["claude"]')));
    expect(edited.needsYou.map((n) => n.reason_code)).toEqual(["agent_hook_failed"]);
    expect(readFileSync(file(), "utf8")).toBe(`${text}// mine\n`);

    writeFileSync(file(), text);
    await renderManagedHooks(ctx(HOOK('["claude"]')));
    expect(existsSync(file())).toBe(false);
    expect(existsSync(mine)).toBe(true);
    expect(Object.keys(state.keys).filter((k) => k.startsWith("hook:pi:"))).toEqual([]);
  });

  it("loads with a fake pi, adds the hook's text to a failed shell result, and leaves other tools alone", async () => {
    const script = join(home, "hook.js");
    writeFileSync(script, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write('GitHub is down: '+JSON.parse(s).command));");
    const policy = ctx(`[hook.github-outage]
event = "after_tool"
tools = ["shell"]
command = "node"
args = ["{library}/hook.js"]
agents = ["pi"]
`, { launch: { node: process.execPath, cli: "/opt/agentcfg/dist/cli.js" }, library: home });
    await renderManagedHooks(policy);
    const mod = join(home, "ext.mjs");
    writeFileSync(mod, readFileSync(file(), "utf8"));
    const { default: extension } = (await import(pathToFileURL(mod).href)) as { default: (pi: unknown) => void };
    const handlers: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
    extension({ on: (name: string, fn: (e: unknown, c: unknown) => Promise<unknown>) => { handlers[name] = fn; } });
    const ctxObj = { sessionManager: { getSessionId: () => "s1" } };
    const shell = { toolName: "bash", input: { command: "gh api x" }, content: [{ type: "text", text: "boom" }], isError: true };
    expect(await handlers.tool_result!(shell, ctxObj)).toEqual({ content: [...shell.content, { type: "text", text: "GitHub is down: gh api x" }] });
    expect(await handlers.tool_result!({ ...shell, toolName: "read" }, ctxObj)).toBeUndefined();
    expect(await handlers.tool_result!({ toolName: "bash" }, null)).toBeUndefined();
  });
});

describe("Codex trust", () => {
  const config = () => join(home, ".codex/config.toml");

  it("records the hook's hash under its key in config.toml, beside the user's own settings, and takes it out with the hook", async () => {
    write(".codex/config.toml", 'model = "x"\n\n[hooks.state."elsewhere:post_tool_use:0:0"]\ntrusted_hash = "sha256:abc"\n');
    write(".codex/hooks.json", `${JSON.stringify({ hooks: { PostToolUse: [foreign] } })}\n`);
    const r = await renderManagedHooks(ctx(HOOK()));
    expect(r.needsYou).toEqual([]);
    const hooks = join(home, ".codex/hooks.json");
    const entry = json(hooks).hooks.PostToolUse[1];
    const state = (parseToml(readFileSync(config(), "utf8")) as any).hooks.state;
    expect(state["elsewhere:post_tool_use:0:0"]).toEqual({ trusted_hash: "sha256:abc" });
    const key = Object.keys(state).find((k) => k.endsWith(":post_tool_use:1:0"))!;
    expect(key.startsWith(join(home, ".codex"))).toBe(true);
    expect(state[key]).toEqual({ trusted_hash: codexHookHash("PostToolUse", entry, entry.hooks[0]) });
    expect(readFileSync(config(), "utf8").startsWith('model = "x"')).toBe(true);

    const text = readFileSync(config(), "utf8");
    expect((await renderManagedHooks(ctx(HOOK()))).changed).toEqual([]);
    expect(readFileSync(config(), "utf8")).toBe(text);

    await renderManagedHooks(ctx(HOOK('["claude"]')));
    expect(readFileSync(config(), "utf8")).toBe('model = "x"\n\n[hooks.state."elsewhere:post_tool_use:0:0"]\ntrusted_hash = "sha256:abc"\n');
  });

  it("hashes a hook the way Codex 0.174 does (checked against its own listing)", () => {
    expect(codexHookHash("PostToolUse", { matcher: "Bash" }, { type: "command", command: "echo hi", timeout: 10 }))
      .toBe("sha256:a2d1a6b5c2671fdd030ebaeda37d29a0ce2caece76fe4d3978160bedb7e69d53");
  });

  it("reports codex_hook_untrusted when Codex holds an older decision for the same entry, and leaves it alone", async () => {
    write(".codex/hooks.json", "{}\n");
    await renderManagedHooks(ctx(HOOK('["codex"]')));
    const key = Object.keys((parseToml(readFileSync(config(), "utf8")) as any).hooks.state)[0]!;
    // the user ran /hooks on an earlier version: Codex wrote its own record outside agentcfg's part
    const theirs = `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "sha256:old"\n`;
    writeFileSync(config(), theirs);
    const r = await renderManagedHooks(ctx(HOOK('["codex"]')));
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["codex_hook_untrusted"]);
    expect(r.needsYou[0]!.action).toContain("/hooks");
    expect(readFileSync(config(), "utf8")).toBe(theirs);
  });
});

describe("{library} in a hook's command", () => {
  it("expands on a Windows path with a space, and a leading ~ or {home}", () => {
    const lib = "C:\\Users\\Pat Doe\\skills";
    expect(expandHookValue("{library}/hooks/x/hook.mjs", lib, "C:\\Users\\Pat Doe")).toBe("C:\\Users\\Pat Doe\\skills\\hooks\\x\\hook.mjs");
    expect(expandHookValue("--cfg={library}/x.json", lib)).toBe("--cfg=C:\\Users\\Pat Doe\\skills/x.json");
    expect(expandHookValue("~/bin/run", "/lib", "/home/pat")).toBe("/home/pat/bin/run");
    expect(expandHookValue("{home}/bin/run", "/lib", "/home/pat")).toBe("/home/pat/bin/run");
    expect(expandHookValue("plain", lib)).toBe("plain");
  });

  it("is quoted into the line an agent runs on Windows", () => {
    const def = { event: "after_tool" as const, command: "node", args: [], timeout: 10 };
    const r = { name: "x", def, command: "C:\\Program Files\\nodejs\\node.exe", args: [expandHookValue("{library}/hooks/x/hook.mjs", "C:\\Users\\Pat Doe\\skills"), "--flag"] };
    expect(hookCommand("claude", r, { node: "C:\\Program Files\\nodejs\\node.exe", cli: "C:\\Users\\Pat Doe\\app\\dist\\cli.js" }, "win32")).toBe(
      '"C:/Program Files/nodejs/node.exe" "C:/Users/Pat Doe/app/dist/hook-run.js" claude x --timeout 10 -- "C:/Program Files/nodejs/node.exe" "C:/Users/Pat Doe/skills/hooks/x/hook.mjs" "--flag"',
    );
  });

  // Codex hands hook commands to `pwsh -Command` on Windows, which treats a leading quoted path as a string.
  it("starts Codex's Windows line with PowerShell's call operator, and only there", () => {
    const def = { event: "after_tool" as const, command: "node", args: [], timeout: 10 };
    const r = { name: "x", def, command: "C:\\nodejs\\node.exe", args: [] };
    const win = { node: "C:\\Users\\Pat Doe\\node.exe", cli: "C:\\app\\dist\\cli.js" };
    expect(hookCommand("codex", r, win, "win32")).toMatch(/^& "C:\/Users\/Pat Doe\/node\.exe" /);
    expect(hookCommand("claude", r, win, "win32")).toMatch(/^"C:/);
    expect(hookCommand("codex", { ...r, command: "/usr/bin/node" }, launch, "darwin")).toMatch(/^"\/usr\/bin\/node" /);
  });

  it("is a dialect row per agent: Pi has no command protocol", () => {
    expect(DIALECTS.pi!.layout).toBe("extension");
  });
});
