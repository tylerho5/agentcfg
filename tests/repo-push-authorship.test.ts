import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { commitAndPush } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// R41: only a clone whose local-only commits are all agentcfg's own is rebased or replayed.
// A user-authored commit keeps the refusal and is never rewritten or pushed.
const SEED = '[targets]\neverywhere = { repos = "*" }\n';

function pair(root: string) {
  const bare = remote(root, SEED, { "pr/SKILL.md": "skill" });
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  return { bare, a, b };
}

const give = (item: string) => `${SEED}\n[[rule]]\ngive = ["${item}"]\nto = "everywhere"\n`;

it("a rejected push does not rebase or push a user-authored commit", async () => {
  const root = tempDir();
  const { bare, a, b } = pair(root);
  writeFileSync(join(b, "pr/SKILL.md"), "user edit\n");
  git(b, "commit", "-qam", "my own skill edit");
  const userCommit = git(b, "rev-parse", "HEAD");

  writeFileSync(join(a, "agentcfg.toml"), give("mcp:zz"));
  git(a, "commit", "-qam", "other device work");
  git(a, "push", "-q");

  writeFileSync(join(b, "agentcfg.toml"), give("mcp:yy"));
  const res = await commitAndPush(b, "agentcfg: sync from b", ["agentcfg.toml"]);
  expect(res.pushed).toBe(false);
  expect(git(b, "rev-list", "HEAD").split("\n")).toContain(userCommit);
  expect(git(bare, "rev-list", "main").split("\n")).not.toContain(userCommit);
  expect(readFileSync(join(b, "pr/SKILL.md"), "utf8")).toBe("user edit\n");
}, 30_000);

it("a rejected push still replays agentcfg's own conflicting commits", async () => {
  const root = tempDir();
  const { bare, a, b } = pair(root);
  writeFileSync(join(b, "agentcfg.toml"), give("mcp:yy"));
  git(b, "commit", "-qam", "agentcfg: give mcp:yy");
  writeFileSync(join(a, "agentcfg.toml"), give("mcp:zz"));
  git(a, "commit", "-qam", "agentcfg: give mcp:zz");
  git(a, "push", "-q");

  writeFileSync(join(b, "agentcfg.toml"), `${give("mcp:yy")}\n[[rule]]\ngive = ["mcp:xx"]\nto = "everywhere"\n`);
  const res = await commitAndPush(b, "agentcfg: give mcp:xx", ["agentcfg.toml"]);
  expect(res.pushed).toBe(true);
  const remoteText = git(bare, "show", "main:agentcfg.toml");
  expect(remoteText).toContain("mcp:yy");
  expect(remoteText).toContain("mcp:xx");
}, 30_000);
