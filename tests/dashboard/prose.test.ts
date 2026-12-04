import { expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { COMMAND_NAMES, copyLabels, prose } from "../../src/dashboard/prose.js";

const code = (text: string) => prose(text).flatMap((s) => ("code" in s ? [s] : []));

it("takes a backticked command exactly as written, without its backticks, and keeps alternatives apart", () => {
  const text = "Claude Code removed mcp:linear from settings.json on this device, so agentcfg leaves it off for Claude Code here; agentcfg.toml and other devices are unchanged. "
    + "Run `agentcfg restore mcp:linear --agent claude` to bring it back, or `agentcfg deny mcp:linear --agent claude` to turn it off everywhere.";
  const found = code(text);
  expect(found).toEqual([
    { code: "agentcfg restore mcp:linear --agent claude", copy: true },
    { code: "agentcfg deny mcp:linear --agent claude", copy: true },
  ]);
  expect(prose(text).some((s) => "text" in s && s.text.includes("`"))).toBe(false);
  expect(copyLabels(found.map((c) => c.code))).toEqual(["Copy restore", "Copy deny"]);
});

it("does not offer to copy a command with a placeholder, backticked or not", () => {
  expect(code("The watcher is off on hub, so memory syncs only on demand. Turn it on with agentcfg install <repo-url> --watch"))
    .toEqual([{ code: "agentcfg install <repo-url> --watch", copy: false }]);
  expect(code("Run `agentcfg source add <alias> <repo-url>` on the hub")).toEqual([{ code: "agentcfg source add <alias> <repo-url>", copy: false }]);
});

it("ends a bare command at prose and punctuation, and reads timestamps apart from commands", () => {
  const text = "The last successful sync was at 2026-11-01T10:00:00Z, over an hour ago. Run agentcfg install-device again, then agentcfg sync.";
  expect(prose(text).filter((s) => !("text" in s))).toEqual([
    { time: "2026-11-01T10:00:00Z" },
    { code: "agentcfg install-device", copy: true },
    { code: "agentcfg sync", copy: true },
  ]);
});

it("labels each copy button by the fewest words that tell the commands apart", () => {
  expect(copyLabels(["agentcfg sync"])).toEqual(["Copy"]);
  expect(copyLabels(["agentcfg memory status", "agentcfg memory sync"])).toEqual(["Copy memory status", "Copy memory sync"]);
});

it("knows the same top-level commands as agentcfg --help", async () => {
  const help = (await run(["--help"])).stdout;
  const listed = help.slice(help.indexOf("Commands:")).split("\n").flatMap((l) => /^ {2}([a-z][\w-]*)/.exec(l)?.[1] ?? []).filter((c) => c !== "help");
  expect([...COMMAND_NAMES].sort()).toEqual(listed.sort());
});
