import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitSkillEdits, commitSkillEditsNow, sync, type SkillCommitTarget } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("A4 commitSkillEdits can skip the settle wait for a present user", () => {
  slow("commits a fresh library skill edit only when settle is skipped", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    writeFileSync(join(a.clone, "pr/SKILL.md"), "---\nname: pr\ndescription: edited\n---\n");
    const target = (): SkillCommitTarget => ({ changed: [], needsYou: [], counts: { pulled_commits: 0, adopted_skills: 0, captured_changes: 0, rendered_files: 0, pushed_commits: 0 } });
    const slow = target();
    expect(await commitSkillEdits({ device: "a", repo: a.clone, searchRoots: [], linkKind: "symlink" }, slow, new Date())).toBe(false);
    expect(git(a.clone, "status", "--porcelain")).toContain("pr/SKILL.md");
    const fast = target();
    expect(await commitSkillEdits({ device: "a", repo: a.clone, searchRoots: [], linkKind: "symlink" }, fast, new Date(), { settle: false })).toBe(true);
    expect(git(a.clone, "status", "--porcelain")).toBe("");
    expect(fast.changed.map((c) => c.item)).toEqual(["skill:pr"]);
  });

  slow("answers none, committed, or a needs-you for the command pull guard", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const dev = { device: "a", repo: a.clone, searchRoots: [], linkKind: "symlink" as const };
    expect(await commitSkillEditsNow(dev)).toBe("none");
    writeFileSync(join(a.clone, "agentcfg.toml"), "# hand edit\n");
    expect(await commitSkillEditsNow(dev)).toBe("none");
    git(a.clone, "checkout", "--", "agentcfg.toml");
    writeFileSync(join(a.clone, "pr/notes.md"), "notes\n");
    expect(await commitSkillEditsNow(dev)).toBe("committed");
    expect(git(a.clone, "status", "--porcelain")).toBe("");
    mkdirSync(join(a.clone, "nested"), { recursive: true });
    writeFileSync(join(a.clone, "nested/SKILL.md"), "---\nname: nested\ndescription: test\n---\n");
    git(join(a.clone, "nested"), "init", "-q");
    expect(await commitSkillEditsNow(dev)).toMatchObject({ reason_code: "intake_nested_repo" });
  });

  slow("does not treat a node_modules drop as a skill edit", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    mkdirSync(join(a.clone, "pr/node_modules/x"), { recursive: true });
    writeFileSync(join(a.clone, "pr/node_modules/x/index.js"), "module.exports=1\n");
    const out: SkillCommitTarget = { changed: [], needsYou: [], counts: { pulled_commits: 0, adopted_skills: 0, captured_changes: 0, rendered_files: 0, pushed_commits: 0 } };
    expect(await commitSkillEdits({ device: "a", repo: a.clone, searchRoots: [], linkKind: "symlink" }, out, new Date(), { settle: false })).toBe(false);
    expect(out.needsYou).toEqual([]);
  });
});
