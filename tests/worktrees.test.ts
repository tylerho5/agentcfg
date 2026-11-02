import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commonGitDir, gitPath, listWorktrees } from "../src/worktrees.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

function withWorktree() {
  const repo = initRepo();
  const wt = join(tempDir(), "wt");
  git(repo, "worktree", "add", "-q", "-b", "side", wt);
  return { repo, wt };
}

describe("worktrees", () => {
  it("lists the main checkout and linked worktrees", async () => {
    const { repo, wt } = withWorktree();
    expect((await listWorktrees(repo)).sort()).toEqual([repo, wt].sort());
    expect((await listWorktrees(wt)).sort()).toEqual([repo, wt].sort());
  });

  it("returns an empty list outside a git repo", async () => {
    expect(await listWorktrees(tempDir())).toEqual([]);
  });

  it("worktree exclude resolves to the common dir", async () => {
    const { repo, wt } = withWorktree();
    const expected = join(repo, ".git", "info", "exclude");
    expect(await gitPath(wt, "info/exclude")).toBe(expected);
    expect(await gitPath(repo, "info/exclude")).toBe(expected);
    expect(await commonGitDir(wt)).toBe(join(repo, ".git"));
  });
});
