import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
const cli = new URL("../dist/cli.js", import.meta.url).pathname;

const SPEC_COMMANDS = [
  "give", "only", "deny", "revoke", "use-plugin", "new", "adopt", "retire", "install",
  "target", "sync", "status", "explain", "matrix", "log", "install-device",
];

describe("cli", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: root, shell: process.platform === "win32" });
    expect(existsSync(cli)).toBe(true);
  }, 60_000);

  it("--help lists every spec command", () => {
    const out = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    const listed = out.split("Commands:")[1]!.split("\n").map((l) => l.trim().split(/\s+/)[0]);
    for (const name of SPEC_COMMANDS) expect(listed).toContain(name);
  });
});
