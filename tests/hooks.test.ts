import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../src/exec.js";
import { installAntigravityHook, sessionCwd } from "../src/hooks/antigravity.js";
import { installSessionHook } from "../src/hooks/claude.js";
import { gitHook, installGitHooks } from "../src/hooks/git.js";
import { stableNode, type Launch } from "../src/hooks/launch.js";
import { installPiExtension } from "../src/hooks/pi.js";
import { installServices } from "../src/hooks/timer.js";
import { startWatch, watchBuild } from "../src/hooks/watch.js";
import { loadState } from "../src/state.js";
import { tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"];
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = join(tempDir(), "home");
  mkdirSync(home, { recursive: true });
  for (const k of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  writeFileSync(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: process.env, stdio: "pipe" });

function project(name = "proj"): string {
  const dir = join(home, "code", name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", `git@github.com:o/${name}.git`);
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function library(): string {
  const lib = join(home, "skills");
  mkdirSync(join(lib, "pr"), { recursive: true });
  writeFileSync(join(lib, "pr", "SKILL.md"), "---\nname: pr\ndescription: test\n---\n");
  writeFileSync(join(lib, "agentcfg.toml"), `[skills]\npr = { repos = ["github.com/o/proj"] }\n`);
  const cfg = join(home, ".config", "agentcfg");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "device.toml"), `device = "t"\nrepo = ${JSON.stringify(lib)}\nsearch_roots = [${JSON.stringify(join(home, "code"))}]\n`);
  return lib;
}

const launch = (cli = CLI): Launch => ({ node: process.execPath, cli });

describe("git post-checkout", () => {
  it("post-checkout on git worktree add places links before return", async () => {
    library();
    const repo = project();
    await installGitHooks([repo], launch());
    const wt = join(home, "code", "proj-wt");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    expect(lstatSync(join(wt, ".claude/skills/pr")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(wt, ".agents/skills/pr")).isSymbolicLink()).toBe(true);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it.each([
    ["the recorded cli is gone", (dir: string) => join(dir, "missing.js")],
    ["agentcfg exits 1", (dir: string) => {
      const p = join(dir, "fail.js");
      writeFileSync(p, "process.stderr.write('boom\\n'); process.exit(1);\n");
      return p;
    }],
  ])("post-checkout exits 0 when agentcfg fails: %s", async (_label, cli) => {
    library();
    const repo = project();
    await installGitHooks([repo], launch(cli(tempDir())));
    const r = spawnSync("git", ["worktree", "add", "-q", "-b", "feat", join(home, "code", "proj-wt")], { cwd: repo, env: process.env, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain("boom");
  });

  it.each(["#!/bin/sh", "#!/usr/bin/env bash"])("chains into an existing core.hooksPath without replacing it (%s)", async (shebang) => {
    library();
    const repo = project();
    const hooks = join(home, "githooks");
    mkdirSync(hooks);
    const marker = join(home, "theirs-ran");
    const theirs = `${shebang}\necho "$3" > "${marker}"\nfalse\n`;
    writeFileSync(join(hooks, "post-checkout"), theirs);
    chmodSync(join(hooks, "post-checkout"), 0o644);
    git(repo, "config", "core.hooksPath", hooks);

    const first = await installGitHooks([repo], launch());
    expect(first.needsYou).toEqual([]);
    expect(first.changed.map((c) => c.item)).toEqual(["git:post-checkout", "git:post-merge"]);
    expect(readFileSync(join(hooks, "post-checkout"), "utf8").startsWith(theirs)).toBe(true);
    expect(statSync(join(hooks, "post-checkout")).mode & 0o111).toBe(0o111);
    expect(existsSync(join(repo, ".git/hooks/post-checkout"))).toBe(false);
    expect((await installGitHooks([repo], launch())).changed).toHaveLength(0);

    const wt = join(home, "code", "proj-wt");
    const r = spawnSync("git", ["worktree", "add", "-q", "-b", "feat", wt], { cwd: repo, env: process.env, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(readFileSync(marker, "utf8").trim()).toBe("1");
    expect(lstatSync(join(wt, ".claude/skills/pr")).isSymbolicLink()).toBe(true);
  });

  it.each([
    ["a relative core.hooksPath (husky)", ".husky/_", "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\"\n"],
    ["a hook that sources another script", "ABS", "#!/bin/sh\n. \"$(dirname \"$0\")/h\"\n"],
  ])("refuses to chain into %s", async (_label, hooksPath, body) => {
    library();
    const repo = project();
    const dir = hooksPath === "ABS" ? join(home, "githooks") : join(repo, hooksPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "post-checkout"), body);
    git(repo, "config", "core.hooksPath", hooksPath === "ABS" ? dir : hooksPath);
    const step = await installGitHooks([repo], launch());
    expect(step.changed).toEqual([]);
    expect(step.needsYou.map((n) => n.reason_code)).toEqual(["git_hook_unchainable"]);
    expect(step.needsYou[0]!.action).toContain(".husky/post-checkout");
    expect(readFileSync(join(dir, "post-checkout"), "utf8")).toBe(body);
  });

  it("a render that holds the lock finishes and releases it even with no time left to wait", async () => {
    library();
    const repo = project();
    const wt = join(home, "code", "proj-wt");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    await gitHook(["0".repeat(40), "x", "1"], wt, process.env, 0);
    expect(lstatSync(join(wt, ".claude/skills/pr")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(home, ".config/agentcfg/sync.lock"))).toBe(false);
  });
});

describe("agent session hooks", () => {
  it.each([
    ["claude", () => join(home, ".claude/settings.json")],
    ["codex", () => join(home, ".codex/hooks.json")],
  ])("Claude hook entry is async with timeout and owned keys only (%s)", async (agent, file) => {
    const theirs = { matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] };
    const old = { matcher: "startup", hooks: [{ type: "command", command: `"/usr/bin/node" "/opt/old/cli.js" hook ${agent}`, timeout: 2 }] };
    const original = `{\n  "model": "opus",\n  "hooks": {\n    "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "guard"}]}],\n    "SessionStart": [${JSON.stringify(theirs)}, ${JSON.stringify(old)}]\n  }\n}\n`;
    mkdirSync(join(file(), ".."), { recursive: true });
    writeFileSync(file(), original);

    const state = loadState();
    expect((await installSessionHook(agent, file(), launch("/opt/a/cli.js"), state)).changed).toHaveLength(1);
    const doc = JSON.parse(readFileSync(file(), "utf8"));
    expect(doc.model).toBe("opus");
    expect(doc.hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }]);
    expect(doc.hooks.SessionStart).toHaveLength(2);
    expect(doc.hooks.SessionStart[0]).toEqual(theirs);
    const ours = doc.hooks.SessionStart[1].hooks[0];
    expect(ours).toMatchObject({ type: "command", async: true });
    expect(ours.command.startsWith(`"${process.execPath}" -e `)).toBe(true);
    expect(ours.command.endsWith(`"/opt/a/cli.js" hook ${agent}`)).toBe(true);
    expect(ours.timeout).toBeLessThanOrEqual(2);
    expect(readFileSync(file(), "utf8").startsWith(`{\n  "model": "opus",\n  "hooks": {\n    "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "guard"}]}],`)).toBe(true);

    expect((await installSessionHook(agent, file(), launch("/opt/a/cli.js"), state)).changed).toHaveLength(0);
    await installSessionHook(agent, file(), launch("/opt/b/cli.js"), state);
    const moved = JSON.parse(readFileSync(file(), "utf8")).hooks.SessionStart;
    expect(moved).toHaveLength(2);
    expect(moved[1].hooks[0].command).toContain("/opt/b/cli.js");
  });

  it.each([
    ["is gone", false],
    ["is present", true],
  ])("the session hook command exits 0 silently when cli.js %s", async (_label, present) => {
    const dir = join(tempDir(), "Program Files");
    mkdirSync(dir);
    const cli = join(dir, "cli.js");
    const out = join(dir, "argv.json");
    if (present) writeFileSync(cli, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(1)));\n`);
    const file = join(home, ".claude/settings.json");
    await installSessionHook("claude", file, launch(cli), loadState());
    const command = JSON.parse(readFileSync(file, "utf8")).hooks.SessionStart[0].hooks[0].command as string;
    const r = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    if (present) expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([cli, "hook", "claude"]);
  });

  it("Antigravity hook owns one named entry with a flat SessionStart list and keeps the user's hooks", async () => {
    const file = join(home, ".gemini/config/hooks.json");
    const theirs = { PreToolUse: [{ matcher: "run_command", hooks: [{ command: "./guard.sh" }] }] };
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ "safety-gate": theirs }, null, 2)}
`);

    expect((await installAntigravityHook(file, launch("/opt/a/cli.js"))).changed).toHaveLength(1);
    const doc = JSON.parse(readFileSync(file, "utf8"));
    expect(doc["safety-gate"]).toEqual(theirs);
    const [ours, ...rest] = doc.agentcfg.SessionStart;
    expect(rest).toEqual([]);
    expect(ours).toMatchObject({ type: "command" });
    expect(ours.command.endsWith(`"/opt/a/cli.js" hook antigravity`)).toBe(true);

    expect((await installAntigravityHook(file, launch("/opt/a/cli.js"))).changed).toHaveLength(0);
    await installAntigravityHook(file, launch("/opt/b/cli.js"));
    expect(JSON.parse(readFileSync(file, "utf8")).agentcfg.SessionStart[0].command).toContain("/opt/b/cli.js");
  });

  it.each([
    ['{"conversationId":"c1","cwd":"/work/app","hookEventName":"SessionStart"}', "/work/app"],
    ['{"cwd":""}', undefined],
    ["not json", undefined],
    ["", undefined],
  ])("Antigravity hook input %j names the session folder %j", (input, want) => {
    expect(sessionCwd(input)).toBe(want);
  });

  it("Pi extension module loads even if agentcfg is missing", async () => {
    const file = join(home, ".pi/agent/extensions/agentcfg.js");
    await installPiExtension(file, { node: join(home, "no-node"), cli: join(home, "no-cli.js") });
    const probe = `
      const m = await import(${JSON.stringify(pathToFileURL(file).href)});
      let handler;
      m.default({ on: (event, fn) => { if (event === "session_start") handler = fn; } });
      await handler({}, {});
      m.default({});
      console.log("ok");
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("ok");
  });
});

describe("stable node path", () => {
  it.each([
    ["the PATH node when it is the running binary", true],
    ["process.execPath when the PATH node is another binary", false],
  ])("records %s", (_n, same) => {
    const dir = tempDir();
    const cellar = join(dir, "Cellar/node/22.1.0/bin/node");
    mkdirSync(join(dir, "Cellar/node/22.1.0/bin"), { recursive: true });
    writeFileSync(cellar, "");
    mkdirSync(join(dir, "bin"));
    if (same) symlinkSync(cellar, join(dir, "bin/node"));
    else writeFileSync(join(dir, "bin/node"), "");
    expect(stableNode(cellar, { PATH: join(dir, "bin") }, "darwin")).toBe(same ? join(dir, "bin/node") : cellar);
  });
});

describe("timer and watcher", () => {
  it.each([
    [1, []],
    [99, ["service_failed", "service_failed"]],
  ])("retries a launchd bootstrap that fails with error 5 after bootout (%d failures)", async (failures, codes) => {
    const tries: number[] = [];
    let left = failures;
    const run: Runner = async (_cmd, args) => {
      if (args[0] !== "bootstrap") return { status: 0, stdout: "", stderr: "" };
      tries.push(1);
      if (left-- > 0) return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await installServices(launch("/opt/a/cli.js"), { run, platform: "darwin", state: loadState(), uid: 501, sleep: async () => undefined });
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(codes);
    expect(tries).toHaveLength(failures === 1 ? 3 : 10);
  });

  it.each([
    ["darwin", ["Library/LaunchAgents/com.agentcfg.sync.plist", "Library/LaunchAgents/com.agentcfg.watch.plist"], "launchctl"],
    ["linux", [".config/systemd/user/agentcfg-sync.timer", ".config/systemd/user/agentcfg-sync.service", ".config/systemd/user/agentcfg-watch.service"], "systemctl"],
    ["win32", [".config/agentcfg/sync.vbs", ".config/agentcfg/watch.vbs"], "schtasks"],
  ] as const)("registers the 20-minute sync and the watcher once on %s", async (platform, files, tool) => {
    const calls: string[][] = [];
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: "", stderr: "" };
    };
    const state = loadState();
    const first = await installServices(launch("/opt/a/cli.js"), { run, platform, state, uid: 501 });
    expect(first.needsYou).toEqual([]);
    const all = files.map((f) => readFileSync(join(home, f), "utf8")).join("\n");
    expect(all).toContain("/opt/a/cli.js");
    if (platform !== "win32") expect(all).toMatch(/1200|20min/);
    expect(calls.some((c) => c[0] === tool)).toBe(true);
    if (platform === "win32") expect(readFileSync(join(home, ".config/agentcfg/sync.task.xml"), "utf16le")).toContain("<Interval>PT20M</Interval>");

    calls.length = 0;
    const again = await installServices(launch("/opt/a/cli.js"), { run, platform, state, uid: 501 });
    expect(again.changed).toEqual([]);
    expect(calls.map((c) => c[platform === "linux" ? 2 : 1])).toEqual(platform === "linux" ? ["is-enabled", "is-enabled"] : platform === "darwin" ? ["print", "print"] : ["/Query", "/Query"]);
  });

  it("debounces surface changes into one quiet sync", async () => {
    const dir = tempDir();
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}");
    let syncs = 0;
    const w = startWatch({ paths: async () => [{ path: file }], sync: async () => void syncs++, debounceMs: 150 });
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(file, '{"a":1}');
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(file, '{"a":2}');
    await new Promise((r) => setTimeout(r, 600));
    w.close();
    expect(syncs).toBe(1);
  });

  it("stops the watcher once when the build it started from is replaced", async () => {
    let build: string | null = "0.14.0|100";
    let stale = 0;
    const w = watchBuild({ read: () => build, onStale: () => void stale++, everyMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    expect(stale).toBe(0);
    build = "0.14.1|200";
    await new Promise((r) => setTimeout(r, 100));
    w.close();
    expect(stale).toBe(1);
  });

  it("keeps the watcher running while the build is unreadable mid-upgrade", async () => {
    let build: string | null = "0.14.0|100";
    let stale = 0;
    const w = watchBuild({ read: () => build, onStale: () => void stale++, everyMs: 20 });
    build = null;
    await new Promise((r) => setTimeout(r, 80));
    w.close();
    expect(stale).toBe(0);
  });

  it("reports no build identity while package.json is unreadable", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async (orig) => {
      const real = await orig<typeof import("node:fs")>();
      return { ...real, readFileSync: ((p: unknown, ...a: unknown[]) => String(p).endsWith("package.json") ? (() => { throw new Error("ENOENT"); })() : (real.readFileSync as (...x: unknown[]) => unknown)(p, ...a)) as typeof real.readFileSync };
    });
    try {
      const { buildIdentity } = await import("../src/version.js");
      expect(buildIdentity()).toBeNull();
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});
