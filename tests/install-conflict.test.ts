import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

describe("install keeps a sync conflict", () => {
  it("exits 3 when the first sync finds an outstanding definition conflict", async () => {
    const f = installFixture(
      `[targets]\neverywhere = { repos = "*" }\n\n[mcp.exa]\nurl = "https://exa.example/mcp"\n\n[[rule]]\ngive = ["skill:pr", "mcp:exa"]\nto   = "everywhere"\n`,
    );
    mkdirSync(join(f.home, ".pi/agent"), { recursive: true });
    writeFileSync(join(f.home, ".pi/agent/mcp-adapter.json"), `{"mcpServers": {"exa": {"command": "python"}}}\n`);
    const r = await run(["install", f.bare, "--json"], f.deps);
    const out = JSON.parse(r.stdout) as { status: string; needs_you: { reason_code: string }[] };
    expect(out.needs_you.map((n) => n.reason_code)).toContain("definition_conflict");
    expect(out.status).toBe("conflict");
    expect(r.code).toBe(3);
  }, 30_000);
});
