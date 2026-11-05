import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);
import { capture } from "../src/capture.js";
import type { Device } from "../src/device.js";
import { parsePolicy } from "../src/policy/parse.js";
import { visible } from "../src/policy/resolve.js";
import { loadState } from "../src/state.js";
import { git, tempDir } from "./helpers/git.js";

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
const BASE = `[targets]\neverywhere = { repos = "*" }\n`;
const ID = "github.com/o/r";

function checkout(): string {
  const dir = join(home, "code", "r");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", `git@${ID.replace("/", ":")}.git`);
  return dir;
}

const run = async (text: string) =>
  capture(device(), text, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });

describe("C8 Claude project .mcp.json is a capture surface", () => {
  slow("captures an untracked project server for every agent in that repo", async () => {
    const repo = checkout();
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { notion: { command: "npx", args: ["-y", "@notion/mcp"] } } }));
    const out = await run(BASE);
    expect(out.needsYou).toEqual([]);
    expect(out.conflicts).toEqual([]);
    const p = parsePolicy(out.text, []).policy;
    expect(p.mcp.notion).toEqual({ command: "npx", args: ["-y", "@notion/mcp"] });
    expect(out.changes.map((c) => c.summary)).toEqual([
      expect.stringMatching(/Defined mcp:notion/),
      expect.stringMatching(/give rule/),
    ]);
    for (const agent of ["claude", "pi", "codex"]) expect(visible(p, "mcp:notion", agent, ID)).toBe(true);
    expect(visible(p, "mcp:notion", "pi", "github.com/o/other")).toBe(false);
  });

  slow("leaves a tracked project .mcp.json alone", async () => {
    const repo = checkout();
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { notion: { command: "npx" } } }));
    git(repo, "add", "-f", ".mcp.json");
    git(repo, "-c", "user.name=u", "-c", "user.email=u@example.com", "commit", "-qm", "team mcp");
    const out = await run(BASE);
    expect(out.text).toBe(BASE);
    expect(out.changes).toEqual([]);
    expect(out.needsYou).toEqual([]);
  });
});
