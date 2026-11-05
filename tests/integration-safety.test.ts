import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BUNDLED_SKILL } from "../src/install.js";
import { sync } from "../src/sync.js";
import { loadState, saveState } from "../src/state.js";
import { mcpLocation, ownedAt, setOwned } from "../src/surfaces.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

const keys = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
beforeEach(() => { saved = Object.fromEntries(keys.map((key) => [key, process.env[key]])); });
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it("a nested installed clone does not keep another installed adoption out of the commit", async () => {
  const root = tempDir();
  const bare = remote(root);
  const dev = device(root, "a", bare);
  dev.use();
  const nested = join(dev.clone, "installed/old/cloned");
  mkdirSync(nested, { recursive: true });
  git(nested, "init", "-q", "-b", "main");
  writeFileSync(join(nested, "SKILL.md"), "---\nname: cloned\ndescription: test\n---\n");
  git(nested, "add", "-A");
  git(nested, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "skill");
  git(dev.clone, "add", "installed");
  git(dev.clone, "commit", "-qm", "existing nested clone");
  git(dev.clone, "push", "-q");
  const incoming = join(dev.home, ".claude/skills/incoming");
  mkdirSync(incoming, { recursive: true });
  writeFileSync(join(incoming, "SKILL.md"), "---\nname: incoming\ndescription: test\nauthor: other\n---\n");
  const result = await sync({ scope: "all", quiet: false }, dev.deps());
  expect(result.needsYou.some((n) => n.reason_code === "intake_nested_repo")).toBe(true);
  expect(git(bare, "ls-tree", "-r", "--name-only", "main")).toContain("installed/other/incoming/SKILL.md");
}, 30_000);

it("sync persists the release of a deleted Claude checkout", async () => {
  const root = tempDir();
  const dev = device(root, "a", remote(root));
  dev.use();
  const location = mcpLocation("claude", join(dev.home, "deleted-checkout"));
  const state = loadState();
  setOwned(state, location, { ctx: "old" });
  saveState(state);
  await sync({ scope: "all", quiet: false }, dev.deps());
  expect(ownedAt(loadState(), location)).toEqual({});
}, 30_000);

it("sync repairs a missing bundled skill and leaves a clean committed library", async () => {
  const root = tempDir();
  const dev = device(root, "a", remote(root));
  dev.use();
  const result = await sync({ scope: "all", quiet: false }, dev.deps());
  expect(existsSync(join(dev.clone, BUNDLED_SKILL, "SKILL.md"))).toBe(true);
  expect(result.changed.some((c) => c.item === `skill:${BUNDLED_SKILL}`)).toBe(true);
  expect(git(dev.clone, "status", "--porcelain")).toBe("");
  const again = await sync({ scope: "all", quiet: false }, dev.deps());
  expect(again.changed).toEqual([]);
}, 30_000);

it("sync reports tracked ownership and journal stores without modifying them", async () => {
  const root = tempDir();
  const dev = device(root, "a", remote(root));
  dev.use();
  const dir = join(dev.home, ".config/agentcfg");
  mkdirSync(dir, { recursive: true });
  const owned = join(dir, "owned.json");
  const journal = join(dir, "journal.jsonl");
  writeFileSync(owned, '{"links":{},"keys":{},"hashes":{}}\n');
  writeFileSync(journal, "");
  git(dev.home, "init", "-q", "-b", "main");
  git(dev.home, "add", "--", ".config/agentcfg/owned.json", ".config/agentcfg/journal.jsonl");
  git(dev.home, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "stores");
  const before = [readFileSync(owned, "utf8"), readFileSync(journal, "utf8")];
  const result = await sync({ scope: "all", quiet: false }, dev.deps());
  for (const file of [owned, journal]) {
    expect(result.needsYou.some((n) => n.reason_code === "tracked_config" && n.action.includes(file))).toBe(true);
  }
  expect([readFileSync(owned, "utf8"), readFileSync(journal, "utf8")]).toEqual(before);
}, 30_000);
