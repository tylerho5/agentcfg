import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { git } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

const SECRET = "PROBE_FAKE_TOKEN";
const USERINFO = `https://probe-user:${SECRET}@127.0.0.1:1/skills.git`;
const QUERY = `https://127.0.0.1:1/skills.git?token=${SECRET}`;
const SEMICOLON_QUERY = `https://127.0.0.1:1/skills.git?x=1;access_token=${SECRET}`;
const SEMICOLON_FRAGMENT = `https://127.0.0.1:1/skills.git#x=1;access_token=${SECRET}`;

describe("install never prints a repository credential", () => {
  it.each([
    ["userinfo in the repo URL", USERINFO],
    ["a token in the query string", QUERY],
    ["a token after a ; in the query string", SEMICOLON_QUERY],
    ["a token after a ; in the fragment", SEMICOLON_FRAGMENT],
  ])("redacts %s on a repo mismatch", async (_label, url) => {
    const f = installFixture();
    git(f.home, "clone", "-q", f.bare, join(f.home, "skills"));
    const r = await run(["install", url, "--json"], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).not.toContain("probe-user");
    const out = JSON.parse(r.stdout) as { unchanged: { reason: string }[]; needs_you: { action: string }[] };
    expect(out.unchanged[0]!.reason).toContain("[redacted]");
    expect(out.needs_you[0]!.action).toContain("[redacted]");
  });

  it("redacts the URL and git's message when the clone fails", async () => {
    const f = installFixture();
    const r = await run(["install", USERINFO], f.deps);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(r.stdout).not.toContain("probe-user");
    expect(existsSync(join(f.home, "skills"))).toBe(false);
  });

  it("redacts the shared URL helper without touching a plain path", async () => {
    const f = installFixture();
    const { redactUrl } = await import("../src/redact.js");
    expect(redactUrl(QUERY)).toBe("https://127.0.0.1:1/skills.git?token=[redacted]");
    expect(redactUrl(USERINFO)).toBe("https://[redacted]@127.0.0.1:1/skills.git");
    expect(redactUrl(f.bare)).toBe(f.bare);
  });
});
