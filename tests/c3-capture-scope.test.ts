import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture } from "../src/capture.js";
import type { Device } from "../src/device.js";
import { parsePolicy } from "../src/policy/parse.js";
import { visible } from "../src/policy/resolve.js";
import { loadState } from "../src/state.js";
import { tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    PI_CODING_AGENT_DIR: join(home, ".pi/agent"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });

const NARROW = `[mcp.discord]
command = "node"

[targets]
everywhere = { repos = "*" }
fbw = { repos = "github.com/camr0/fly-by-wire" }
pi-only = { agents = ["pi"] }

[[rule]]
give = ["mcp:discord"]
to = "fbw"

[[rule]]
only = ["mcp:discord"]
to = "pi-only"
`;

const run = async (text: string) =>
  capture(device(), text, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });

const FBW = "github.com/camr0/fly-by-wire";

describe("C3 capture keeps a narrow grant narrow", () => {
  it("does not widen a repo-scoped give with an only rule when Claude adds the server at user scope", async () => {
    const file = join(home, ".claude/.claude.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: { discord: { type: "stdio", command: "node" } } }));
    const out = await run(NARROW);
    expect(out.text).toBe(NARROW);
    expect(out.changes).toEqual([]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_blocked"]);
    expect(out.needsYou[0]!.action).toMatch(/rule r-[0-9a-f]+ keeps it off/);
    const p = parsePolicy(out.text, []).policy;
    expect(visible(p, "mcp:discord", "pi", null)).toBe(false);
    expect(visible(p, "mcp:discord", "pi", "github.com/x/y")).toBe(false);
    expect(visible(p, "mcp:discord", "pi", FBW)).toBe(true);
    expect(visible(p, "mcp:discord", "claude", FBW)).toBe(false);
  });

  it("does not widen a repo-scoped give when a deny blocks the adding agent at user scope", async () => {
    const text = `[mcp.exa]\ncommand = "exa"\n\n[targets]\neverywhere = { repos = "*" }\nfbw = { repos = "github.com/camr0/fly-by-wire" }\n\n[[rule]]\ngive = ["mcp:exa"]\nto = "fbw"\n\n[[rule]]\ndeny = ["mcp:exa"]\nto = { agents = ["codex"] }\n`;
    const file = join(home, ".codex/config.toml");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `[mcp_servers.exa]\ncommand = "exa"\n`);
    const out = await run(text);
    expect(out.text).toBe(text);
    expect(out.changes).toEqual([]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_blocked"]);
    expect(visible(parsePolicy(out.text, []).policy, "mcp:exa", "pi", "github.com/x/y")).toBe(false);
    expect(visible(parsePolicy(out.text, []).policy, "mcp:exa", "pi", FBW)).toBe(true);
  });
});
