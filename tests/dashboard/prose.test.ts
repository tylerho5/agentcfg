import { expect, it } from "vitest";
import { run } from "../../src/cli.js";
import { COMMANDS, copyLabels, prose } from "../../src/dashboard/prose.js";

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

it("ends a bare command at prose and punctuation, reads timestamps apart from commands, and copies only a command its words complete", () => {
  const text = "The last successful sync was at 2026-11-01T10:00:00Z, over an hour ago. Run agentcfg install-device again, then agentcfg sync.";
  expect(prose(text).filter((s) => !("text" in s))).toEqual([
    { time: "2026-11-01T10:00:00Z" },
    { code: "agentcfg install-device", copy: false },
    { code: "agentcfg sync", copy: true },
  ]);
});

it("does not offer to copy a bare command whose arguments the prose cannot delimit", () => {
  const copies = (text: string) => code(text).map((c) => c.copy);
  expect(copies("notes.md changed after agentcfg edited it, so agentcfg left it. Run agentcfg park C:\\work\\app\\notes.md to keep your version.")).toEqual([false]);
  expect(copies("Run agentcfg park /work/my app/notes.md to keep your version.")).toEqual([false]);
  expect(copies("Run `agentcfg park /work/app/notes.md` to keep your version.")).toEqual([true]);
});

it("labels each copy button by the fewest words that tell the commands apart", () => {
  expect(copyLabels(["agentcfg sync"])).toEqual(["Copy"]);
  expect(copyLabels(["agentcfg memory status", "agentcfg memory sync"])).toEqual(["Copy memory status", "Copy memory sync"]);
});

it("offers to copy a command only when the words before its options fill its arguments", () => {
  const copies = (text: string) => code(text).map((c) => c.copy);
  expect(copies("Run `agentcfg memory check-store notes --config memory.toml` there")).toEqual([true]);
  expect(copies("Run `agentcfg source add tools` first")).toEqual([false]);
  expect(copies("Run `agentcfg memory` to see")).toEqual([false]);
  expect(copies("Run `agentcfg sync now`")).toEqual([false]);
  expect(copies("Run `agentcfg park a.json b.json`")).toEqual([true]);
});

// Walks agentcfg --help down to each command that runs and reads the arguments it lists.
async function helpArgs(path: string[] = [], out: Record<string, string> = {}): Promise<Record<string, string>> {
  const help = (await run([...path, "--help"])).stdout;
  for (const line of help.slice(help.indexOf("Commands:")).split("\n")) {
    const m = /^ {2}([a-z][\w-]*)((?: (?:\[options\]|<[^>]+>|\[[^\]]+\]))*)/.exec(line);
    if (!m || m[1] === "help") continue;
    const sub = [...path, m[1]!];
    if ((await run([...sub, "--help"])).stdout.includes("\nCommands:")) await helpArgs(sub, out);
    else out[sub.join(" ")] = m[2]!.replace(" [options]", "").trim();
  }
  return out;
}

it("knows every command and its arguments as agentcfg --help lists them", async () => {
  expect({ ...COMMANDS }).toEqual(await helpArgs());
});
