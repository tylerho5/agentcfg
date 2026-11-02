import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitError, runGit } from "../src/git.js";
import { repoIdentity, normalizeRemote } from "../src/identity.js";
import { listWorktrees } from "../src/worktrees.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

describe("git failures", () => {
  it("throws GitError when git cannot run, instead of reporting no origin", async () => {
    const dir = initRepo({ origin: "https://github.com/o/r" });
    const bin = join(tempDir(), "no-such-git");
    await expect(repoIdentity(dir, { bin })).rejects.toBeInstanceOf(GitError);
    await expect(listWorktrees(dir, { bin })).rejects.toBeInstanceOf(GitError);
  });

  it("throws GitError on timeout", async () => {
    const opts = { bin: process.execPath, timeoutMs: 200 };
    await expect(runGit(tempDir(), ["-e", "setTimeout(() => {}, 5000)"], opts)).rejects.toBeInstanceOf(GitError);
  });

  it("strips repo-pinning env vars from the child", async () => {
    const a = initRepo({ origin: "https://github.com/o/a" });
    const b = initRepo({ origin: "https://github.com/o/b" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(a, ".git");
    try {
      expect(await repoIdentity(b)).toBe("github.com/o/b");
      expect((await runGit(b, ["rev-parse", "--show-toplevel"])).stdout).toBe(git(b, "rev-parse", "--show-toplevel"));
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe("normalizeRemote malformed input", () => {
  it("does not throw on a bad percent escape", () => {
    expect(() => normalizeRemote("https://github.com/o/r%zz")).not.toThrow();
  });
});
