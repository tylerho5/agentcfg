import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NAME } from "../src/name.js";
import { setReach } from "../src/policy/edit.js";
import { give } from "../src/policy/reach.js";
import { pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// The replay writes a local recovery tag before it resets the branch and deletes it once the
// replay has settled (either way). No tag survives, and no commit is left unreachable without one.
const SEED = "";

function pair(root: string) {
  const bare = remote(root, SEED);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  return { bare, a, b };
}

const backups = (clone: string) => git(clone, "tag", "-l", `${NAME}-replay-backup-*`).split("\n").filter(Boolean);

it.each(["replay succeeds", "replay rolls back"])("no recovery tag survives when the %s", async (mode) => {
  const root = tempDir();
  const { a, b } = pair(root);
  for (const [clone, item] of [[a, "plugin:one"], [b, "plugin:two"]] as const) {
    const file = join(clone, "agentcfg.toml");
    writeFileSync(file, setReach(readFileSync(file, "utf8"), item, give(undefined, { agents: [`${item.slice(7)}-agent`], repos: null })));
    git(clone, "commit", "-qam", `agentcfg: deny ${item}`);
  }
  git(a, "push", "-q");

  const local = git(b, "rev-parse", "HEAD");
  const policy = readFileSync(join(b, "agentcfg.toml"), "utf8");
  if (mode === "replay rolls back") {
    writeFileSync(join(b, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect((await pull(b)).state).toBe("diverged");
  } else {
    expect((await pull(b)).state).toBe("ahead");
  }

  expect(backups(b)).toEqual([]);
  if (mode === "replay rolls back") {
    expect(git(b, "rev-parse", "HEAD")).toBe(local);
    expect(readFileSync(join(b, "agentcfg.toml"), "utf8")).toBe(policy);
  } else {
    expect(git(b, "log", "-1", "--format=%s")).toMatch(new RegExp(`^${NAME}: `));
    expect(existsSync(join(b, ".git", "rebase-merge"))).toBe(false);
  }
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("a successful replay removes a recovery tag left by an interrupted one", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  for (const [clone, item] of [[a, "plugin:one"], [b, "plugin:two"]] as const) {
    const file = join(clone, "agentcfg.toml");
    writeFileSync(file, setReach(readFileSync(file, "utf8"), item, give(undefined, { agents: [`${item.slice(7)}-agent`], repos: null })));
    git(clone, "commit", "-qam", `agentcfg: deny ${item}`);
  }
  git(a, "push", "-q");
  git(b, "tag", `${NAME}-replay-backup-deadbeef0000`, "HEAD");

  expect((await pull(b)).state).toBe("ahead");
  expect(backups(b)).toEqual([]);
}, 30_000);
