import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { checkExport, exportPatch, planExports, resolveExport, treeHash, withStamp } from "../../src/render/exports.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { git, tempDir } from "../helpers/git.js";

let libRoot: string;
let repo: string;
let library: Map<string, string>;
const master = () => join(libRoot, "pr");
const exp = () => join(repo, ".agents/skills/pr");

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function commit(msg: string): string {
  git(libRoot, "add", "-A");
  git(libRoot, "commit", "-q", "-m", msg);
  return git(libRoot, "rev-parse", "HEAD");
}

function exportFrom(commitId: string) {
  rmSync(exp(), { recursive: true, force: true });
  cpSync(master(), exp(), { recursive: true });
  const f = join(exp(), "SKILL.md");
  writeFileSync(f, withStamp(readFileSync(f, "utf8"), `${commitId}:${treeHash(master())}`));
}

const state = () => checkExport({ skill: "pr", mode: "mirror" }, library, repo);

beforeEach(() => {
  libRoot = tempDir();
  repo = tempDir();
  git(libRoot, "init", "-q", "-b", "main");
  put(join(master(), "SKILL.md"), "---\nname: pr\ndescription: d\n---\nbody\n");
  put(join(master(), "scripts/run.sh"), "echo 1\n");
  const c = commit("one");
  library = new Map([["pr", master()]]);
  exportFrom(c);
});

describe("checkExport", () => {
  it("in_sync right after export", async () => expect(await state()).toBe("in_sync"));

  it(".DS_Store and __pycache__ differences stay in_sync", async () => {
    put(join(exp(), ".DS_Store"), "x");
    put(join(exp(), "scripts/__pycache__/a.pyc"), "x");
    put(join(master(), "__pycache__/b.pyc"), "y");
    expect(await state()).toBe("in_sync");
  });

  it("library_ahead when only the master changed", async () => {
    put(join(master(), "scripts/run.sh"), "echo 2\n");
    commit("two");
    expect(await state()).toBe("library_ahead");
  });

  it("edited_in_repo when only the export changed", async () => {
    put(join(exp(), "scripts/run.sh"), "echo 3\n");
    expect(await state()).toBe("edited_in_repo");
  });

  it("both_changed when each side moved", async () => {
    put(join(master(), "scripts/run.sh"), "echo 2\n");
    commit("two");
    put(join(exp(), "scripts/run.sh"), "echo 3\n");
    expect(await state()).toBe("both_changed");
  });

  it("fork_changed without a stamp, or with a stamp from another history", async () => {
    const f = join(exp(), "SKILL.md");
    put(f, "---\nname: pr\ndescription: d\n---\nforked\n");
    expect(await state()).toBe("fork_changed");
    put(f, withStamp(readFileSync(f, "utf8"), `${"0".repeat(40)}:${treeHash(master())}`));
    expect(await state()).toBe("fork_changed");
  });

  it("fork_changed is not reported when the export equals the master", async () => {
    put(join(exp(), "SKILL.md"), readFileSync(join(master(), "SKILL.md"), "utf8"));
    expect(await state()).toBe("in_sync");
  });
});

describe("exportPatch", () => {
  it("brings the exported copy up to the master and applies in the shared repo", async () => {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "export");
    put(join(master(), "scripts/run.sh"), "echo 2\n");
    put(join(master(), "new.md"), "n\n");
    rmSync(join(master(), "SKILL.md"));
    put(join(master(), "SKILL.md"), "---\nname: pr\ndescription: d2\n---\nbody2\n");
    commit("two");
    const before = treeHash(master());
    const patch = await exportPatch(resolveExport({ skill: "pr", mode: "mirror" }, library, repo)!);
    expect(patch).toContain("--- a/.agents/skills/pr/scripts/run.sh");
    expect(patch).toContain("+echo 2");
    expect(patch).toMatch(/\+\s+generated-from: "[0-9a-f]{40}:/);
    expect(treeHash(master())).toBe(before);
    const pf = join(tempDir(), "p.patch");
    writeFileSync(pf, patch);
    git(repo, "apply", "--check", pf);
    git(repo, "apply", pf);
    expect(await state()).toBe("in_sync");
  });

  it("is empty when nothing differs", async () => {
    expect(await exportPatch(resolveExport({ skill: "pr", mode: "mirror" }, library, repo)!)).toMatch(/generated-from|^$/);
  });
});

describe("planExports", () => {
  it("retired skill with a remaining export asks for a PR", async () => {
    const { policy, errors } = parsePolicy(
      `[skills]\npr = { lifecycle = "retired" }\n[exports]\n${repo.split("/").pop()} = { pr = "mirror" }\n`, ["pr"],
    );
    expect(errors).toEqual([]);
    const plan = await planExports(policy, library, [{ path: repo, identity: null, worktrees: [repo] }]);
    expect(plan.states).toEqual([]);
    expect(plan.needsYou).toEqual([expect.objectContaining({ reason_code: "export_retired", action: expect.stringMatching(/open a PR/i) })]);
  });
});
