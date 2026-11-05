import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { addRule } from "../src/policy/edit.js";
import { pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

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
