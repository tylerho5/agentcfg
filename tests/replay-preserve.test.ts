import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { addRule, removeRule } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

it.each(["whole rule", "other item"])("semantic replay combines revocations of %s", async (mode) => {
  const root = tempDir();
  const seed = addRule('[targets]\neverywhere = { repos = "*" }\n', { verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" });
  const bare = remote(root, seed.text);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  const rewrite = (items: string[]) => addRule(removeRule(seed.text, seed.id), { id: seed.id, verb: "give", items, to: "everywhere" }).text;
  writeFileSync(join(a, "agentcfg.toml"), mode === "whole rule" ? removeRule(seed.text, seed.id) : rewrite(["mcp:two"]));
  writeFileSync(join(b, "agentcfg.toml"), rewrite(["mcp:one"]));
  for (const clone of [a, b]) git(clone, "commit", "-qam", "agentcfg: revoke");
  git(a, "push", "-q");
  expect((await pull(b)).state).not.toBe("diverged");
  expect(parsePolicy(readFileSync(join(b, "agentcfg.toml"), "utf8"), []).policy.rules).toEqual([]);
}, 30_000);

it("semantic replay rolls back when its commit fails", async () => {
  const root = tempDir();
  const bare = remote(root, '[targets]\neverywhere = { repos = "*" }\n');
  const a = join(root, "a");
  const b = join(root, "b");
  for (const [clone, item] of [[a, "mcp:one"], [b, "mcp:two"]] as const) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
    const file = join(clone, "agentcfg.toml");
    writeFileSync(file, addRule(readFileSync(file, "utf8"), { verb: "deny", items: [item!], to: "everywhere" }).text);
    git(clone, "commit", "-qam", "agentcfg: deny");
  }
  git(a, "push", "-q");
  const head = git(b, "rev-parse", "HEAD");
  const before = readFileSync(join(b, "agentcfg.toml"), "utf8");
  writeFileSync(join(b, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(b, "agentcfg.toml"), "utf8")).toBe(before);
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("semantic replay preserves a committed deletion alongside both policy edits", async () => {
  const root = tempDir();
  const bare = remote(root, '[targets]\neverywhere = { repos = "*" }\n', { "pr/SKILL.md": "skill", "pr/obsolete.txt": "old" });
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  for (const [clone, agent] of [[a, "pi"], [b, "claude"]] as const) {
    const file = join(clone, "agentcfg.toml");
    writeFileSync(file, addRule(readFileSync(file, "utf8"), { verb: "deny", items: ["skill:pr"], to: { agents: [agent] } }).text);
    if (clone === b) rmSync(join(b, "pr/obsolete.txt"));
    git(clone, "add", "-A");
    git(clone, "commit", "-qm", `agentcfg: deny pr for ${agent}`);
  }
  git(a, "push", "-q");
  expect((await pull(b)).state).not.toBe("diverged");
  expect(existsSync(join(b, "pr/obsolete.txt"))).toBe(false);
  const text = readFileSync(join(b, "agentcfg.toml"), "utf8");
  expect(text).toContain('agents = ["pi"]');
  expect(text).toContain('agents = ["claude"]');
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("replays a local pin move onto a diverged remote", async () => {
  const pinA = "a".repeat(40);
  const pinB = "b".repeat(40);
  const seed = `[targets]\neverywhere = { repos = "*" }\n\n[sources.s]\nrepo = "https://example.com/o/r"\npin = "${pinA}"\n`;
  const root = tempDir();
  const bare = remote(root, seed);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  const fileA = join(a, "agentcfg.toml");
  writeFileSync(fileA, addRule(readFileSync(fileA, "utf8"), { verb: "deny", items: ["mcp:one"], to: "everywhere" }).text);
  git(a, "commit", "-qam", "agentcfg: deny");
  git(a, "push", "-q");
  const fileB = join(b, "agentcfg.toml");
  writeFileSync(fileB, readFileSync(fileB, "utf8").replace(pinA, pinB));
  git(b, "commit", "-qam", "agentcfg: update pin");
  expect((await pull(b)).state).not.toBe("diverged");
  const text = readFileSync(fileB, "utf8");
  expect(text).toContain(pinB);
  expect(text).not.toContain(pinA);
  expect(parsePolicy(text, [], { s: null }).policy.rules).toHaveLength(1);
}, 30_000);
