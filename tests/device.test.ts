import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listLibrary, loadDevice, pinDeviceHomes, pinHomes, withTopLevel, withTriggers } from "../src/device.js";
import { tempDir } from "./helpers/git.js";

let saved: [string | undefined, string | undefined];
let home: string;
beforeEach(() => {
  saved = [process.env.HOME, process.env.USERPROFILE];
  home = tempDir();
  process.env.HOME = process.env.USERPROFILE = home;
});
afterEach(() => {
  for (const [k, v] of [["HOME", saved[0]], ["USERPROFILE", saved[1]]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("device", () => {
  it("loads device.toml from the config dir, expanding ~ and {home}", () => {
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    writeFileSync(join(home, ".config/agentcfg/device.toml"),
      `device = "mac"\nrepo = "{home}/skills"\nsearch_roots = ["~/code", "/srv/dev"]\n`);
    expect(loadDevice()).toEqual({
      device: "mac", repo: join(home, "skills"), searchRoots: [join(home, "code"), resolve("/srv/dev")], linkKind: "symlink",
      triggers: { timer: true, watch: true, gitHooks: true, serve: false },
    });
  });

  it("pins each agent home to [homes], and drops an inherited one the device leaves out", () => {
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    const file = join(home, ".config/agentcfg/device.toml");
    const withHomes = (line: string) => writeFileSync(file, `device = "mac"\nrepo = "~/skills"\n\n[homes]\n${line}\n`);
    withHomes(`codex = "~/work/.codex"`);
    const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: "/other/.claude", CODEX_HOME: "/other/.codex", PATH: "/bin" };
    pinHomes(env, loadDevice().homes);
    expect(env).toEqual({ CODEX_HOME: join(home, "work/.codex"), PATH: "/bin" });
    withHomes(`cursor = "~/.cursor"`);
    expect(() => loadDevice()).toThrow(/homes\.cursor is not one of claude, codex, pi/);
    // A relative home, or on Windows one rooted without a drive, resolves differently for different callers.
    for (const value of [`".claude-work"`, String.raw`'\agent'`]) {
      withHomes(`claude = ${value}`);
      expect(() => loadDevice()).toThrow(/homes\.claude must be an absolute path or start with ~/);
    }
  });

  it("re-reads [homes] on each pin, so a running watcher follows an edit to the device file", () => {
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    const file = join(home, ".config/agentcfg/device.toml");
    const env: NodeJS.ProcessEnv = {};
    writeFileSync(file, `device = "mac"\nrepo = "~/skills"\n\n[homes]\nclaude = "~/.claude-work"\n`);
    pinDeviceHomes(env);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude-work"));
    writeFileSync(file, `device = "mac"\nrepo = "~/skills"\n`);
    pinDeviceHomes(env);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("reads [triggers], with a key left out as off and a file without the table as all on", () => {
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    const file = join(home, ".config/agentcfg/device.toml");
    writeFileSync(file, `device = "mac"\nrepo = "~/skills"\n\n[triggers]\nwatch = true\n`);
    expect(loadDevice().triggers).toEqual({ timer: false, watch: true, gitHooks: false, serve: false });
    writeFileSync(file, `device = "mac"\nrepo = "~/skills"\n\n[triggers]\nwatch = "yes"\n`);
    expect(() => loadDevice()).toThrow(/triggers\.watch must be true or false/);
  });

  it("rewrites [triggers] in place and keeps top-level keys above it", () => {
    const text = withTriggers(`device = "mac"\nrepo = "~/skills"\n\n[triggers]\ntimer = true\n`, { timer: false, watch: true, gitHooks: false, serve: false });
    expect(text).toBe(`device = "mac"\nrepo = "~/skills"\n\n[triggers]\ntimer     = false\nwatch     = true\ngit_hooks = false\nserve     = false\n`);
    const withMemory = withTopLevel(text, `memory_repo = "~/agent-memory"`);
    mkdirSync(join(home, ".config/agentcfg"), { recursive: true });
    writeFileSync(join(home, ".config/agentcfg/device.toml"), withMemory);
    expect(loadDevice()).toMatchObject({ memoryRepo: join(home, "agent-memory"), triggers: { timer: false, watch: true, gitHooks: false, serve: false } });
  });

  it("lists top-level and installed/<author> skills; a top-level name wins", () => {
    const lib = join(home, "lib");
    for (const d of ["pr", "installed/acme/pr", "installed/acme/tool", "notes"]) mkdirSync(join(lib, d), { recursive: true });
    for (const d of ["pr", "installed/acme/pr", "installed/acme/tool"]) writeFileSync(join(lib, d, "SKILL.md"), "");
    expect(Object.fromEntries(listLibrary(lib))).toEqual({ pr: join(lib, "pr"), tool: join(lib, "installed/acme/tool") });
  });
});
