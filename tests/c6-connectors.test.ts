import { existsSync, readFileSync } from "node:fs";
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

const hasGmail = (dev: { clone: string; name: string }) => {
  const file = join(dev.clone, "devices", `${dev.name}.toml`);
  return existsSync(file) && readFileSync(file, "utf8").includes("connector:Gmail");
};

describe("C6 connectors in the device inventory", () => {
  slow("keeps this device's connector through a failed query, then drops it once the device no longer lists it", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(GMAIL) }));
    expect(hasGmail(a)).toBe(true);
    const failed = await sync({ scope: "all", quiet: false }, a.deps({ run: FAIL }));
    expect(failed.status).toBe("no_change");
    expect(hasGmail(a)).toBe(true);
    await sync({ scope: "all", quiet: false }, a.deps({ run: connectors(NONE) }));
    expect(hasGmail(a)).toBe(false);
    expect(git(a.clone, "status", "--porcelain")).toBe("");
  });
});
