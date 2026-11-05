import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);
import type { Runner } from "../src/exec.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const connectors = (stdout: string): Runner => async (cmd, args) =>
  cmd === "claude" && args[0] === "mcp" && args[1] === "list"
    ? { status: 0, stdout, stderr: "" }
    : { status: 0, stdout: "", stderr: "" };

const GMAIL = "Checking MCP server health...\n\nclaude.ai Gmail: https://gmail.mcp.claude.com/mcp - ✓ Connected\n";
const NONE = "Checking MCP server health...\n\nNo MCP servers configured.\n";
const FAIL: Runner = async (cmd, args) =>
  cmd === "claude" && args[0] === "mcp" && args[1] === "list"
    ? { status: 1, stdout: "", stderr: "not logged in" }
    : { status: 0, stdout: "", stderr: "" };

const commits = (bare: string) => Number(git(bare, "rev-list", "--count", "main"));
const hasGmail = (dev: { clone: string }) => readFileSync(join(dev.clone, "agentcfg.toml"), "utf8").includes("connector:Gmail");

describe("C6 [external] connectors converge across devices", () => {
  slow("keeps a connector another device added instead of flip-flopping a commit each round", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);
    const rounds: number[] = [];
    for (let i = 0; i < 3; i++) {
      a.use();
      await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(GMAIL) }));
      b.use();
      await sync({ scope: "all", quiet: false }, b.deps({ run: connectors(NONE) }));
      rounds.push(commits(bare));
    }
    expect(new Set(rounds.slice(1)).size).toBe(1);
    expect(hasGmail(a)).toBe(true);
    expect(hasGmail(b)).toBe(true);
  });

  slow("keeps another device's connector through a failed local query, then does not drop it", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(GMAIL) }));
    b.use();
    await sync({ scope: "all", quiet: false }, b.deps({ run: FAIL }));
    expect(hasGmail(b)).toBe(true);
    const r = await sync({ scope: "all", quiet: false }, b.deps({ run: connectors(NONE) }));
    expect(r.status).toBe("no_change");
    expect(git(b.clone, "status", "--porcelain")).toBe("");
    b.use();
    expect(hasGmail(b)).toBe(true);
  });

  slow("observing another device's connector does not claim ownership of it", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);
    const drive = "claude.ai Drive: https://drive.mcp.claude.com/mcp - ✓ Connected\n";
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(GMAIL) }));
    b.use();
    await sync({ scope: "all", quiet: false }, b.deps({ run: connectors(GMAIL + drive) }));
    const count = commits(bare);
    await sync({ scope: "all", quiet: false }, b.deps({ run: connectors(drive) }));
    expect(hasGmail(b)).toBe(true);
    expect(commits(bare)).toBe(count);
  });

  slow("drops a connector the device that added it no longer lists", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(GMAIL) }));
    expect(hasGmail(a)).toBe(true);
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(NONE) }));
    expect(hasGmail(a)).toBe(false);
  });
});
