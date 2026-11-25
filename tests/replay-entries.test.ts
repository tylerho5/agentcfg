import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setReach, setRepoCopy } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { give, nowhere } from "../src/policy/reach.js";
import { pull } from "../src/repo.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// Replay re-applies each local entry edit on the remote file, and stops where the remote changed the same entry.
const SEED = "[plugins]\none = {}\ntwo = {}\n";

function pair(root: string, seed = SEED) {
  const bare = remote(root, seed);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  return { bare, a, b };
}

const file = (clone: string) => join(clone, "agentcfg.toml");
const edit = (clone: string, fn: (text: string) => string, message: string) => {
  writeFileSync(file(clone), fn(readFileSync(file(clone), "utf8")));
  git(clone, "commit", "-qam", `agentcfg: ${message}`);
};
const reach = (clone: string) => parsePolicy(readFileSync(file(clone), "utf8"), []).policy.reach;

it("replay composes edits to different entries", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  edit(a, (t) => setReach(t, "plugin:one", null), "revoke plugin:one");
  edit(b, (t) => setReach(t, "plugin:two", nowhere()), "deny plugin:two");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(Object.keys(reach(b))).toEqual(["plugin:two"]);
  expect(reach(b)["plugin:two"]).toEqual(nowhere());
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("replay adds a new entry beside the remote's", async () => {
  const root = tempDir();
  const { a, b } = pair(root, "");
  edit(a, (t) => setReach(t, "plugin:one", nowhere()), "deny plugin:one");
  edit(b, (t) => setReach(t, "plugin:two", give(undefined, { agents: ["claude"], repos: null })), "give plugin:two");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(Object.keys(reach(b)).sort()).toEqual(["plugin:one", "plugin:two"]);
}, 30_000);

it("replay carries a repo_copy change onto the remote's edit of the same entry", async () => {
  const root = tempDir();
  const { a, b } = pair(root, "[mcp.x]\ncommand = \"c\"\nagents = \"all\"\n");
  edit(a, (t) => setReach(t, "mcp:x", give(undefined, { agents: ["claude"], repos: null })), "limit mcp:x");
  edit(b, (t) => setRepoCopy(t, "mcp:x", give(undefined, { agents: ["pi"], repos: null })), "use the repo copy of mcp:x");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  const { policy } = parsePolicy(readFileSync(file(b), "utf8"), []);
  expect(policy.repoCopy?.["mcp:x"]).toEqual(give(undefined, { agents: ["pi"], repos: null }));
  expect(policy.reach["mcp:x"]).toEqual(give(undefined, { agents: ["claude"], repos: null }));
}, 30_000);

it("an entry both sides changed parks the device and leaves both files as they are", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  edit(a, (t) => setReach(t, "plugin:one", give(undefined, { agents: ["pi"], repos: null })), "limit plugin:one");
  edit(b, (t) => setReach(t, "plugin:one", nowhere()), "deny plugin:one");
  git(a, "push", "-q");
  const head = git(b, "rev-parse", "HEAD");
  const before = readFileSync(file(b), "utf8");

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  // Git for Windows checks the file out with CRLF when the replay restores it.
  expect(readFileSync(file(b), "utf8").replace(/\r\n/g, "\n")).toBe(before);
}, 30_000);
