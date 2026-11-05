import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture, toDef } from "../src/capture.js";
import type { Device } from "../src/device.js";
import { importMachine } from "../src/importer.js";
import { parsePolicy } from "../src/policy/parse.js";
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

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");
const device = (): Device => ({ device: "t", repo: join(home, "lib"), searchRoots: [join(home, "code")], linkKind: "symlink" });
const BASE = `[targets]\neverywhere = { repos = "*" }\n`;

const CASES = [
  ["a query token in a positional url", { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp?api_key=TOKEN123"] }, "TOKEN123"],
  ["userinfo in a positional url", { command: "npx", args: ["-y", "mcp-remote", "https://user:pass@mcp.example.com/mcp"] }, "pass"],
  ["an absolute Authorization header", { command: "npx", args: ["-y", "srv", "--header", "Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a short -H Authorization header", { command: "npx", args: ["-y", "srv", "-H", "Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a --header= form", { command: "npx", args: ["-y", "srv", "--header=Authorization: Bearer TOKEN123"] }, "TOKEN123"],
  ["a Cookie header", { command: "npx", args: ["-y", "srv", "--header", "Cookie: session=TOKEN123"] }, "TOKEN123"],
  ["an api-key header", { command: "npx", args: ["-y", "srv", "--header", "X-Api-Key: TOKEN123"] }, "TOKEN123"],
] as const;

async function runCapture(text: string) {
  return capture(device(), text, { state: loadState(), getSecret: async () => null, setSecret: async () => undefined });
}

describe("C1 credentials in MCP args", () => {
  it.each(CASES)("capture refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const out = await runCapture(BASE);
    expect([out.text, out.changes]).toEqual([BASE, []]);
    expect(out.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(JSON.stringify(out.needsYou)).not.toContain(secret);
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it.each(CASES)("import refuses %s", async (_label, server, secret) => {
    write(piUser(), JSON.stringify({ mcpServers: { remote: server } }));
    const r = await importMachine(device());
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["capture_secret_inline"]);
    expect(r.policyText).not.toContain("mcp:remote");
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it.each(CASES)("parse rejects a hand-edited policy with %s", async (_label, server) => {
    const args = ([...((server as unknown as { args: readonly string[] }).args)] as string[]).map((a) => JSON.stringify(a)).join(", ");
    const text = `${BASE}[mcp.remote]\ncommand = "npx"\nargs = [${args}]\n`;
    const { errors } = parsePolicy(text, []);
    expect(errors.map((e) => e.message)).toEqual([expect.stringMatching(/credential/)]);
  });

  it.each([
    ["a scoped package install", { command: "npx", args: ["-y", "@scope/server"] }],
    ["a plain remote url", { command: "npx", args: ["-y", "mcp-remote", "https://mcp.example.com/mcp"] }],
    ["a header name that is not sensitive", { command: "npx", args: ["-y", "srv", "--header", "X-Trace: on"] }],
  ])("still accepts %s", async (_label, server) => {
    expect("def" in toDef(server as unknown as Record<string, string>, home)).toBe(true);
  });
});
