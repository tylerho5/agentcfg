import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DIALECTS } from "../src/hooks/managed/dialects.js";
import { parseRunnerArgs, runHook } from "../src/hooks/managed/run.js";

const dir = mkdtempSync(join(tmpdir(), "agentcfg-hook-run-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const script = (name: string, body: string) => {
  const file = join(dir, name);
  writeFileSync(file, body);
  return file;
};
// Prints the canonical input it was given, so a test sees what the runner passed.
const echo = script("echo.js", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write('seen '+s));");
const quiet = script("quiet.js", "process.stdin.resume().on('end',()=>{});");
const marker = join(dir, "ran");
const touch = script("touch.js", `require('fs').writeFileSync(${JSON.stringify(marker)},'1');process.stdout.write('ran');`);
const hang = script("hang.js", "process.stdin.resume();setTimeout(()=>{},60000);");

const argv = (agent: string, hook: string, flags: string[] = []) => [agent, "outage", ...flags, "--", process.execPath, hook];

// Payloads as the agents sent them in probe runs on Windows (paths and ids shortened).
const CLAUDE_FAILURE = {
  session_id: "c1", cwd: "C:\\work", hook_event_name: "PostToolUseFailure", tool_name: "Bash",
  tool_input: { command: "gh api repos/acme/nope" }, error: "Command exited with non-zero status code 1", tool_use_id: "toolu_1",
};
const CLAUDE_SUCCESS = {
  session_id: "c1", hook_event_name: "PostToolUse", tool_name: "mcp__github__list_issues", tool_input: { owner: "acme" },
  tool_response: "[]", tool_use_id: "toolu_2",
};
const CODEX = {
  session_id: "x1", turn_id: "t1", cwd: "C:\\work", hook_event_name: "PostToolUse", model: "m", tool_name: "Bash",
  tool_input: { command: "gh api repos/acme/nope" }, tool_response: '{"message":"Not Found"}gh: Not Found (HTTP 404)\n', tool_use_id: "exec-1",
};
const ANTIGRAVITY = {
  conversationId: "a1", hookEventName: "PostToolUse", cwd: "C:\\work", stepIdx: 5,
  toolCall: { id: "toolu_1", name: "run_command", args: { CommandLine: "gh api repos/acme/nope" } },
  result: "gh: Not Found (HTTP 404)\nCommand exited with code 1",
};

const seen = (out: string) => JSON.parse(out.slice(out.indexOf("seen ") + 5)) as Record<string, unknown>;

describe("the hook runner", () => {
  it("parses the command line the renderer writes", () => {
    expect(parseRunnerArgs(["codex", "outage", "--timeout", "7", "--tools", "shell,mcp", "--", "node", "a b.mjs", "--x"])).toEqual({
      agent: "codex", name: "outage", timeout: 7, tools: ["shell", "mcp"], command: "node", args: ["a b.mjs", "--x"],
    });
    expect(parseRunnerArgs(["codex", "outage", "--", "node"])).toMatchObject({ timeout: 10, tools: null });
    expect(parseRunnerArgs(["codex", "outage"])).toBeNull();
  });

  it("gives Claude the hook's text as additional context for the event that fired, with the canonical input on stdin", () => {
    const reply = JSON.parse(runHook(argv("claude", echo), JSON.stringify(CLAUDE_FAILURE))) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(reply.hookSpecificOutput.hookEventName).toBe("PostToolUseFailure");
    expect(seen(reply.hookSpecificOutput.additionalContext)).toEqual({
      event: "after_tool", agent: "claude", session: "c1", tool: "shell", tool_name: "Bash", command: "gh api repos/acme/nope",
      failed: true, output: "Command exited with non-zero status code 1",
    });
  });

  it("calls a Claude MCP tool class mcp and leaves out the command", () => {
    const reply = JSON.parse(runHook(argv("claude", echo), JSON.stringify(CLAUDE_SUCCESS))) as { hookSpecificOutput: { additionalContext: string } };
    expect(seen(reply.hookSpecificOutput.additionalContext)).toMatchObject({ tool: "mcp", tool_name: "mcp__github__list_issues", failed: false, output: "[]" });
    expect(seen(reply.hookSpecificOutput.additionalContext)).not.toHaveProperty("command");
  });

  it("gives Codex the same reply shape and leaves failed unknown", () => {
    const reply = JSON.parse(runHook(argv("codex", echo), JSON.stringify(CODEX))) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(reply.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(seen(reply.hookSpecificOutput.additionalContext)).toMatchObject({ agent: "codex", session: "x1", tool: "shell", failed: null, output: CODEX.tool_response });
  });

  it("gives Antigravity the result with the hook's text after it, and reads failure from the exit line", () => {
    const reply = JSON.parse(runHook(argv("antigravity", echo), JSON.stringify(ANTIGRAVITY))) as { overwriteResult: string };
    expect(reply.overwriteResult.startsWith(`${ANTIGRAVITY.result}\n\nseen `)).toBe(true);
    expect(seen(reply.overwriteResult)).toMatchObject({ agent: "antigravity", session: "a1", tool: "shell", tool_name: "run_command", command: "gh api repos/acme/nope", failed: true });
    const ok = runHook(argv("antigravity", echo), JSON.stringify({ ...ANTIGRAVITY, result: "done\nCommand exited with code 0" }));
    expect(seen(JSON.parse(ok).overwriteResult)).toMatchObject({ failed: false });
  });

  it.each([
    ["claude", CLAUDE_FAILURE, ""],
    ["codex", CODEX, ""],
    ["antigravity", ANTIGRAVITY, "{}"],
  ])("shows %s nothing when the hook prints nothing", (agent, payload, silent) => {
    expect(runHook(argv(agent, quiet), JSON.stringify(payload))).toBe(silent);
  });

  it("shows nothing when the hook exits non-zero, cannot start, or the input is not JSON", () => {
    expect(runHook(["claude", "outage", "--", process.execPath, join(dir, "missing.js")], JSON.stringify(CLAUDE_FAILURE))).toBe("");
    expect(runHook(argv("claude", echo), "not json")).toBe("");
    expect(runHook(argv("antigravity", echo), "not json")).toBe("{}");
  });

  it("never starts the hook for a tool outside its tools list", () => {
    const read = { ...CLAUDE_FAILURE, tool_name: "Read" };
    expect(runHook(argv("claude", touch, ["--tools", "shell,mcp"]), JSON.stringify(read))).toBe("");
    expect(existsSync(marker)).toBe(false);
    expect(runHook(argv("claude", touch, ["--tools", "shell,mcp"]), JSON.stringify(CLAUDE_FAILURE))).not.toBe("");
    expect(existsSync(marker)).toBe(true);
  });

  it("shows nothing for a hook that hangs past its timeout", () => {
    const started = Date.now();
    expect(runHook(argv("codex", hang, ["--timeout", "1"]), JSON.stringify(CODEX))).toBe("");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("truncates the output it passes to 8 KB", () => {
    const big = { ...CODEX, tool_response: "x".repeat(20_000) };
    const reply = JSON.parse(runHook(argv("codex", echo), JSON.stringify(big))) as { hookSpecificOutput: { additionalContext: string } };
    expect((seen(reply.hookSpecificOutput.additionalContext).output as string).length).toBe(8192);
  });

  it("runs as the built dist/hook-run.js entry, with stdin and stdout", () => {
    const built = fileURLToPath(new URL("../dist/hook-run.js", import.meta.url));
    const res = spawnSync(process.execPath, [built, ...argv("codex", echo)], { input: JSON.stringify(CODEX), encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).hookSpecificOutput.hookEventName).toBe("PostToolUse");
    const none = spawnSync(process.execPath, [built, ...argv("antigravity", quiet)], { input: JSON.stringify(ANTIGRAVITY), encoding: "utf8" });
    expect(none.stdout).toBe("{}");
  });

  it("has a dialect for each agent and only Pi runs in process", () => {
    expect(Object.keys(DIALECTS).sort()).toEqual(["antigravity", "claude", "codex", "pi"]);
    expect(DIALECTS.pi!.parse).toBeUndefined();
  });
});
