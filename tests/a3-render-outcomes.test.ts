import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import { sync } from "../src/sync.js";
import { tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);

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

describe("A3 sync exposes per-destination render outcomes", () => {
  const POLICY = `[mcp.demo]\ncommand = "demo"\n\n[targets]\neverywhere = { repos = "*" }\n\n[[rule]]\ngive = ["mcp:demo"]\nto = "everywhere"\n`;

  slow("a failed Claude destination is failed with its reason, not an applied config effect", async () => {
    const bare = remote(root, POLICY);
    const a = device(root, "a", bare);
    a.use();
    const run: Runner = async (cmd, args) => {
      if (cmd === "claude" && args[1] === "add-json") return { status: 1, stdout: "", stderr: "boom" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));
    const claude = r.render.filter((o) => o.destination.startsWith("claude:"));
    expect(claude.length).toBeGreaterThan(0);
    expect(claude.every((o) => o.state === "failed")).toBe(true);
    expect(claude.map((o) => o.reason_code)).toContain("mcp_failed");
    expect(r.effect.some((e) => e.agent === "claude" && e.item === "mcp:demo" && e.after === "enabled")).toBe(false);
    expect(r.render.some((o) => o.agent === "pi" && o.state === "applied" && o.item === "mcp:demo")).toBe(true);
  });
});
