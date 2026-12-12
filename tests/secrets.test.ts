import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunOptions, Runner } from "../src/exec.js";
import { getSecret, SecretLocked, secretsInBothStores, securityQuote, setSecret } from "../src/secrets.js";
import { tempDir } from "./helpers/git.js";

interface Call {
  cmd: string;
  args: string[];
  opts: RunOptions;
}

function fake(reply: (c: Call) => { status: number; stdout?: string; stderr?: string } | "missing") {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, opts = {}) => {
    const c = { cmd, args, opts };
    calls.push(c);
    const r = reply(c);
    if (r === "missing") throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

const VALUE = "s3cret value";

describe("secrets", () => {
  it.each([
    ["darwin", "security", ["find-generic-password", "-s", "enplace", "-a", "TOKEN", "-w"]],
    ["linux", "secret-tool", ["lookup", "service", "enplace", "account", "TOKEN"]],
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
    expect(calls[0]!.opts.env?.ENPLACE_SECRET_NAME).toBe("TOKEN");
  });

  it.each(["darwin", "linux", "win32"] as const)("%s: not found is null", async (platform) => {
    const { run } = fake(() => ({ status: 44 }));
    expect(await getSecret("TOKEN", { platform, run, file: join(tempDir(), "s.toml") })).toBeNull();
  });

  it("macOS: a keychain this session cannot unlock is reported, unless the fallback file holds the name", async () => {
    const file = join(tempDir(), "secrets.toml");
    const { run } = fake(() => ({ status: 36 }));
    await expect(getSecret("TOKEN", { platform: "darwin", run, file })).rejects.toBeInstanceOf(SecretLocked);
    writeFileSync(file, `TOKEN = "${VALUE}"\n`);
    expect(await getSecret("TOKEN", { platform: "darwin", run, file })).toBe(VALUE);
  });

  it("lists names the fallback file holds that the keychain also holds, asking only whether each exists", async () => {
    const file = join(tempDir(), "secrets.toml");
    writeFileSync(file, `BOTH = "a"\nFILE_ONLY = "b"\n`);
    const { run, calls } = fake((c) => ({ status: c.args[4] === "BOTH" ? 0 : 44 }));
    const both = await secretsInBothStores(["BOTH", "FILE_ONLY", "STORE_ONLY"], { platform: "darwin", run, file });
    expect(both).toEqual([{ name: "BOTH", store: "the macOS keychain", file }]);
    expect(calls.map((c) => c.args)).toEqual([
      ["find-generic-password", "-s", "enplace", "-a", "BOTH"],
      ["find-generic-password", "-s", "enplace", "-a", "FILE_ONLY"],
    ]);
  });

  it("an unreadable fallback file is not a reason to fail the two-stores check", async () => {
    const file = join(tempDir(), "secrets.toml");
    writeFileSync(file, "not = [toml");
    const { run, calls } = fake(() => ({ status: 0 }));
    expect(await secretsInBothStores(["TOKEN"], { platform: "darwin", run, file })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("storing in the platform store drops that name's copy from the fallback file and keeps the others", async () => {
    const file = join(tempDir(), "secrets.toml");
    writeFileSync(file, `TOKEN = "old"\nOTHER = "x"\n`);
    const { run } = fake(() => ({ status: 0 }));
    expect(await setSecret("TOKEN", VALUE, { platform: "darwin", run, file })).toEqual({ store: "platform" });
    expect(readFileSync(file, "utf8")).not.toContain("TOKEN");
    expect(readFileSync(file, "utf8")).toContain("OTHER");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each(["linux", "win32"] as const)("%s stores the value through stdin, never argv", async (platform) => {
    const { run, calls } = fake(() => ({ status: 0 }));
    await setSecret("TOKEN", VALUE, { platform, run, file: join(tempDir(), "s.toml") });
    expect(calls[0]!.args.join(" ")).not.toContain(VALUE);
    expect(calls[0]!.opts.input).toBe(VALUE);
  });

  it("falls back to a 0600 file when the platform tool is missing", async () => {
    const file = join(tempDir(), "enplace/secrets.toml");
    const { run } = fake(() => "missing");
    expect(await getSecret("TOKEN", { platform: "linux", run, file })).toBeNull();
    await setSecret("TOKEN", VALUE, { platform: "linux", run, file });
    await setSecret("OTHER", "x", { platform: "linux", run, file });
    expect(await getSecret("TOKEN", { platform: "linux", run, file })).toBe(VALUE);
    expect(readFileSync(file, "utf8")).toContain("OTHER");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("macOS stores through security -i on stdin, never argv", async () => {
    const { run, calls } = fake(() => ({ status: 0 }));
    await setSecret("TOKEN", VALUE, { platform: "darwin", run, file: join(tempDir(), "s.toml") });
    expect(calls[0]!.args).toEqual(["-i"]);
    expect(calls[0]!.opts.input).toBe(`add-generic-password -U -s enplace -a TOKEN -w ${securityQuote(VALUE)}\n`);
  });

  it.each(['plain', 'with space', 'q"uote', 'back\\slash\\', `mix " \\ ' x`])("security -i quoting round-trips %s", (v) => {
    const unquote = (q: string) => {
      expect(q.startsWith('"') && q.endsWith('"')).toBe(true);
      let out = "";
      for (let i = 1; i < q.length - 1; i++) {
        if (q[i] === "\\") i++;
        else expect(q[i]).not.toBe('"');
        out += q[i];
      }
      return out;
    };
    expect(unquote(securityQuote(v))).toBe(v);
  });

  it("falls back to the file when the secret service is unreachable", async () => {
    const file = join(tempDir(), "enplace/secrets.toml");
    const { run } = fake(() => ({ status: 1, stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY" }));
    expect(await setSecret("TOKEN", VALUE, { platform: "linux", run, file })).toEqual({ store: "file", file });
    expect(await getSecret("TOKEN", { platform: "linux", run, file })).toBe(VALUE);
  });
});
