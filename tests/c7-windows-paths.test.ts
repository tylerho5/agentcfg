import { describe, expect, it, vi } from "vitest";
import { toDef } from "../src/capture.js";
import { resolveRepo, type Workspace } from "../src/commands/common.js";
import { isAbsolutePath, parsePolicy } from "../src/policy/parse.js";

vi.mock("../src/device.js", async (orig) => ({
  ...(await orig<typeof import("../src/device.js")>()),
  checkoutAt: async (dir: string) => ({ path: dir, identity: "github.com/acme/app", worktrees: [dir] }),
}));

const WIN_HOME = "C:\\Users\\Tyler Ho";
const win = (args: string[]) => {
  const r = toDef({ command: "node", args }, WIN_HOME);
  if (!("def" in r)) throw new Error(r.code);
  return r.def.args;
};

describe("C7 Windows capture paths", () => {
  it("maps backslash and drive-letter home prefixes to {home} with forward slashes", () => {
    expect(win([
      "C:\\Users\\Tyler Ho\\code\\server.mjs",
      "C:/Users/Tyler Ho/code/other.mjs",
      "c:\\users\\tyler ho\\Code\\third.mjs",
      "--config=C:\\Users\\Tyler Ho\\cfg.json",
    ])).toEqual([
      "{home}/code/server.mjs",
      "{home}/code/other.mjs",
      "{home}/Code/third.mjs",
      "--config={home}/cfg.json",
    ]);
  });

  it("still refuses a Windows path outside the home folder", () => {
    expect(toDef({ command: "node", args: ["C:\\Users\\Other\\x.mjs"] }, WIN_HOME)).toMatchObject({ code: "capture_absolute_path" });
    expect(win(["--flag", "plain.doc"])).toEqual(["--flag", "plain.doc"]);
  });

  it("keeps POSIX home prefixes case-sensitive", () => {
    const r = toDef({ command: "node", args: ["/Users/t/code/a.mjs", "docs/readme.md"] }, "/Users/t");
    expect("def" in r && r.def.args).toEqual(["{home}/code/a.mjs", "docs/readme.md"]);
  });

  it("serializes a Windows capture into a policy that re-parses without absolute paths", () => {
    const r = toDef({ command: "node", args: ["C:\\Users\\Tyler Ho\\code\\server.mjs"] }, WIN_HOME);
    if (!("def" in r)) throw new Error(r.code);
    expect(r.def.args!.every((a) => !isAbsolutePath(a))).toBe(true);
    const text = `[mcp.srv]\ncommand = "node"\nargs = ${JSON.stringify(r.def.args)}\n`;
    const { errors } = parsePolicy(text, []);
    expect(errors).toEqual([]);
  });
});

describe("C7 Windows --repo paths", () => {
  it.each([
    ["win32", "C:\\Users\\Tyler Ho\\code\\app"],
    ["darwin", "/Users/t/code/app"],
  ] as const)("resolves a %s checkout path to its origin and folder name", async (platform, path) => {
    const ws = { policy: { targets: {} }, repos: [], platform, cwd: "/" } as unknown as Workspace;
    expect(await resolveRepo(ws, path, { register: true })).toEqual({ identity: "github.com/acme/app", register: { name: "app", repos: "github.com/acme/app" } });
  });
});
