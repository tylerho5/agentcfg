import { describe, expect, it } from "vitest";
import { makeRunner } from "../src/exec.js";

const env = { PATH: "C:\\Windows\\system32;C:\\Users\\Tyler Ho\\AppData\\Roaming\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\system32\\cmd.exe" };

function capture(files: string[]) {
  const calls: { file: string; args: string[]; verbatim: boolean }[] = [];
  const run = makeRunner({
    platform: "win32", env, exists: (p) => files.includes(p),
    execFile: ((file: string, args: string[], opts: { windowsVerbatimArguments?: boolean }, cb: (e: null, o: string, s: string) => void) => {
      calls.push({ file, args, verbatim: !!opts.windowsVerbatimArguments });
      cb(null, "", "");
      return { stdin: { end: () => undefined } };
    }) as never,
  });
  return { run, calls };
}

describe("runCommand on Windows", () => {
  it("runs an .exe found through PATHEXT directly", async () => {
    const { run, calls } = capture(["C:\\Windows\\system32\\schtasks.exe"]);
    await run("schtasks", ["/Query"]);
    expect(calls).toEqual([{ file: "C:\\Windows\\system32\\schtasks.exe", args: ["/Query"], verbatim: false }]);
  });

  it("runs a .cmd shim through cmd.exe with every argument quoted and escaped", async () => {
    const shim = "C:\\Users\\Tyler Ho\\AppData\\Roaming\\npm\\claude.cmd";
    const { run, calls } = capture([shim]);
    await run("claude", ["mcp", "add-json", '{"env":{"K":"a&b|c%PATH%"}}']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(env.ComSpec);
    expect(calls[0]!.verbatim).toBe(true);
    const [d, s, c, line] = calls[0]!.args;
    expect([d, s, c]).toEqual(["/d", "/s", "/c"]);
    expect(line).toBe(
      '"C:\\Users\\Tyler^ Ho\\AppData\\Roaming\\npm\\claude.cmd ^^^"mcp^^^" ^^^"add-json^^^" ' +
      '^^^"{\\^^^"env\\^^^":{\\^^^"K\\^^^":\\^^^"a^^^&b^^^|c^^^%PATH^^^%\\^^^"}}^^^""',
    );
  });

  it("refuses a newline in an argument for a .cmd shim", async () => {
    const { run, calls } = capture(["C:\\Users\\Tyler Ho\\AppData\\Roaming\\npm\\claude.cmd"]);
    await expect(run("claude", ["a\nb"])).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
