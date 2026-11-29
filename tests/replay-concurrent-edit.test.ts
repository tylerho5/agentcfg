import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NAME } from "../src/name.js";
import { setReach } from "../src/policy/edit.js";
import { nowhere } from "../src/policy/reach.js";
import { commitAndPush, pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// An agent keeps editing the library while a sync talks to the remote. Whatever the sync does to
// integrate a diverged clone, an edit that lands during the fetch or the push must survive it.
const EDIT = "edited while the sync ran\n";
const sh = (p: string) => `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;

function pair() {
  const root = tempDir();
  const bare = remote(root, "", { "pr/SKILL.md": "skill\n", "notes/SKILL.md": "notes\n" });
  const [a, b] = ["a", "b"].map((n) => {
    const clone = join(root, n);
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", n);
    git(clone, "config", "user.email", `${n}@example.com`);
    return clone;
  });
  return { root, bare, a: a!, b: b! };
}

// Both clones add a [plugins] entry, so a rebase conflicts and the semantic replay runs.
function ownPolicyCommit(clone: string, item: string) {
  const file = join(clone, "agentcfg.toml");
  writeFileSync(file, setReach(readFileSync(file, "utf8"), item, nowhere()));
  git(clone, "commit", "-qam", `${NAME}: deny ${item}`);
}

// The next fetch (uploadpack) or push (receivepack) from clone runs `effect` before talking to the remote.
function during(clone: string, kind: "uploadpack" | "receivepack", effect: string) {
  const script = join(clone, "..", `during-${kind}.sh`);
  const program = kind === "uploadpack" ? "upload-pack" : "receive-pack";
  writeFileSync(script, `${effect}\ngit config --file ${sh(join(clone, ".git", "config"))} --unset remote.origin.${kind}\nexec git ${program} "$@"\n`);
  git(clone, "config", `remote.origin.${kind}`, `sh ${sh(script)}`);
}

const appendTo = (file: string) => `printf '%s' ${sh(EDIT)} >> ${sh(file)}`;

it("keeps an edit made during the fetch when replay lands the local commits", async () => {
  const { a, b } = pair();
  ownPolicyCommit(a, "plugin:one");
  git(a, "push", "-q");
  ownPolicyCommit(b, "plugin:two");
  during(b, "uploadpack", appendTo(join(b, "pr", "SKILL.md")));

  expect((await pull(b)).state).toBe("ahead");
  expect(readFileSync(join(b, "pr", "SKILL.md"), "utf8")).toBe(`skill\n${EDIT}`);
  expect(git(b, "status", "--porcelain")).toBe("M pr/SKILL.md");
  const policy = readFileSync(join(b, "agentcfg.toml"), "utf8");
  expect(policy).toContain("one = { agents = [] }");
  expect(policy).toContain("two = { agents = [] }");
}, 30_000);

it("refuses to land, and keeps the edit, when the edit touches a file the remote changed", async () => {
  const { a, b } = pair();
  ownPolicyCommit(a, "plugin:one");
  writeFileSync(join(a, "notes", "SKILL.md"), "notes from a\n");
  git(a, "commit", "-qam", "edit notes");
  git(a, "push", "-q");
  ownPolicyCommit(b, "plugin:two");
  const head = git(b, "rev-parse", "HEAD");
  during(b, "uploadpack", appendTo(join(b, "notes", "SKILL.md")));

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(b, "notes", "SKILL.md"), "utf8")).toBe(`notes\n${EDIT}`);
}, 30_000);

it("keeps an edit made during a rejected push when the retry replays the commit", async () => {
  const { bare, a, b } = pair();
  ownPolicyCommit(a, "plugin:one");
  git(a, "push", "-q");
  const file = join(b, "agentcfg.toml");
  writeFileSync(file, setReach(readFileSync(file, "utf8"), "plugin:two", nowhere()));
  during(b, "receivepack", appendTo(join(b, "pr", "SKILL.md")));

  const r = await commitAndPush(b, `${NAME}: deny plugin:two`, ["agentcfg.toml"]);
  expect(r.pushed).toBe(true);
  expect(readFileSync(join(b, "pr", "SKILL.md"), "utf8")).toBe(`skill\n${EDIT}`);
  const pushed = git(bare, "show", "main:agentcfg.toml");
  expect(pushed).toContain("one = { agents = [] }");
  expect(pushed).toContain("two = { agents = [] }");
}, 30_000);

it("never orphans a commit made in the clone while the replay is being built", async () => {
  const { a, b } = pair();
  ownPolicyCommit(a, "plugin:one");
  git(a, "push", "-q");
  ownPolicyCommit(b, "plugin:two");
  // The replay commit runs the clone's hooks inside the scratch worktree; this one commits in the clone itself.
  const hook = join(b, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh\nif [ "$(pwd -P)" != "$(cd ${sh(b)} && pwd -P)" ]; then\n  unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\n  git -C ${sh(b)} -c core.hooksPath=/dev/null commit -q --allow-empty -m "user commit"\nfi\n`, { mode: 0o755 });

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "log", "-1", "--format=%s")).toBe("user commit");
}, 30_000);
