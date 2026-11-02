import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunOptions, Runner } from "../src/exec.js";
import { getSecret, setSecret } from "../src/secrets.js";
import { tempDir } from "./helpers/git.js";

interface Call {
  cmd: string;
  args: string[];
  opts: RunOptions;
}

function fake(reply: (c: Call) => { status: number; stdout?: string } | "missing") {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, opts = {}) => {
    const c = { cmd, args, opts };
    calls.push(c);
    const r = reply(c);
    if (r === "missing") throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
    return { status: r.status, stdout: r.stdout ?? "", stderr: "" };
  };
  return { run, calls };
}

const VALUE = "s3cret value";

describe("secrets", () => {
  it.each([
    ["darwin", "security", ["find-generic-password", "-s", "agentcfg", "-a", "TOKEN", "-w"]],
    ["linux", "secret-tool", ["lookup", "service", "agentcfg", "account", "TOKEN"]],
  ] as const)("%s reads through the platform tool", async (platform, cmd, args) => {
    const { run, calls } = fake(() => ({ status: 0, stdout: `${VALUE}\n` }));
    expect(await getSecret("TOKEN", { platform, run, file: join(tempDir(), "s.toml") })).toBe(VALUE);
    expect(calls).toMatchObject([{ cmd, args }]);
  });

  it("windows reads Credential Manager through PowerShell, passing the name by env", async () => {
    const { run, calls } = fake(() => ({ status: 0, stdout: VALUE }));
    expect(await getSecret("TOKEN", { platform: "win32", run, file: join(tempDir(), "s.toml") })).toBe(VALUE);
    expect(calls[0]!.cmd).toBe("powershell");
    expect(calls[0]!.args.join(" ")).not.toContain("TOKEN");
    expect(calls[0]!.opts.env?.AGENTCFG_SECRET_NAME).toBe("TOKEN");
  });

  it.each(["darwin", "linux", "win32"] as const)("%s: not found is null", async (platform) => {
    const { run } = fake(() => ({ status: 44 }));
    expect(await getSecret("TOKEN", { platform, run, file: join(tempDir(), "s.toml") })).toBeNull();
  });

  it.each(["linux", "win32"] as const)("%s stores the value through stdin, never argv", async (platform) => {
    const { run, calls } = fake(() => ({ status: 0 }));
    await setSecret("TOKEN", VALUE, { platform, run, file: join(tempDir(), "s.toml") });
    expect(calls[0]!.args.join(" ")).not.toContain(VALUE);
    expect(calls[0]!.opts.input).toBe(VALUE);
  });

  it("falls back to a 0600 file when the platform tool is missing", async () => {
    const file = join(tempDir(), "agentcfg/secrets.toml");
    const { run } = fake(() => "missing");
    expect(await getSecret("TOKEN", { platform: "linux", run, file })).toBeNull();
    await setSecret("TOKEN", VALUE, { platform: "linux", run, file });
    await setSecret("OTHER", "x", { platform: "linux", run, file });
    expect(await getSecret("TOKEN", { platform: "linux", run, file })).toBe(VALUE);
    expect(readFileSync(file, "utf8")).toContain("OTHER");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
