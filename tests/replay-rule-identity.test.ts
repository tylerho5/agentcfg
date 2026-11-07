import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { addRule, removeRule, ruleId } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { pull } from "../src/repo.js";
import type { Rule } from "../src/policy/types.js";
import { git, tempDir } from "./helpers/git.js";
import { remote } from "./helpers/two-clone.js";

// A rule without an explicit id is addressed by a content-derived id (R11), so an item edit
// changes the rule's id. Replay must still compose the edit with the remote's version of that rule.
const policy = (items: string[]) => {
  const list = items.map((i) => `"${i}"`).join(", ");
  return `[targets]\neverywhere = { repos = "*" }\n\n[[rule]]\ngive = [${list}]\nto = "everywhere"\n`;
};

const SEED = policy(["mcp:one", "mcp:two"]);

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

const setRule = (clone: string, items: string[]) => writeFileSync(join(clone, "agentcfg.toml"), policy(items));
const rules = (clone: string): Rule[] => parsePolicy(readFileSync(join(clone, "agentcfg.toml"), "utf8"), []).policy.rules;

it("replay composes concurrent item revocations of a rule with no explicit id", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  setRule(a, ["mcp:one"]);
  git(a, "commit", "-qam", "agentcfg: revoke mcp:two");
  setRule(b, ["mcp:two"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:one");
  git(a, "push", "-q");

  expect((await pull(b)).state).not.toBe("diverged");
  const items = rules(b).flatMap((r) => r.items);
  expect(items).not.toContain("mcp:one");
  expect(items).not.toContain("mcp:two");
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("replay keeps an item the remote added to a rule with no explicit id", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  setRule(a, ["mcp:one", "mcp:three", "mcp:two"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:three");
  git(a, "push", "-q");
  setRule(b, ["mcp:one"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:two");

  expect((await pull(b)).state).not.toBe("diverged");
  const found = rules(b);
  expect(found).toHaveLength(1);
  expect([...found[0]!.items].sort()).toEqual(["mcp:one", "mcp:three"]);
}, 30_000);

it("replay applies several local commits in order and is idempotent", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  setRule(a, ["mcp:one", "mcp:four", "mcp:two"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:four");
  git(a, "push", "-q");

  setRule(b, ["mcp:one", "mcp:two", "mcp:three"]);
  git(b, "commit", "-qam", "agentcfg: give mcp:three");
  setRule(b, ["mcp:one", "mcp:three"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:two");
  setRule(b, ["mcp:one", "mcp:three", "mcp:three2"]);
  git(b, "commit", "-qam", "agentcfg: give mcp:three2");

  expect((await pull(b)).state).not.toBe("diverged");
  const merged = [...rules(b).flatMap((r) => r.items)].sort();
  expect(merged).toEqual(["mcp:four", "mcp:one", "mcp:three", "mcp:three2"]);
  const head = git(b, "rev-parse", "HEAD");
  const text = readFileSync(join(b, "agentcfg.toml"), "utf8");

  // The replay commit is local until the next push; pulling again must not replay it again.
  expect((await pull(b)).state).toBe("ahead");
  expect(git(b, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(b, "agentcfg.toml"), "utf8")).toBe(text);
}, 30_000);

// src/commands/items.ts rewrites a rule on revoke: remove the old rule by its id, then add the
// remainder, which writes a fresh explicit id. A hand-written rule has only its derived id.
const revoke = (clone: string, from: Rule, rest: string[]) => {
  const text = readFileSync(join(clone, "agentcfg.toml"), "utf8");
  const whole = { verb: "give" as const, items: from.items, to: from.to };
  const out = addRule(removeRule(text, ruleId(whole)), { verb: whole.verb, items: rest, to: whole.to }).text;
  writeFileSync(join(clone, "agentcfg.toml"), out);
};

it("replay composes a revoke of a hand-written rule with the remote's edit of it", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  setRule(a, ["mcp:one", "mcp:two", "mcp:three"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:three");
  git(a, "push", "-q");

  revoke(b, { verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" }, ["mcp:one"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:two");

  expect((await pull(b)).state).not.toBe("diverged");
  const found = rules(b);
  expect(found).toHaveLength(1);
  expect([...found[0]!.items].sort()).toEqual(["mcp:one", "mcp:three"]);
}, 30_000);

it("retains rule identity across local commits after an id-less rule is rewritten", async () => {
  const root = tempDir();
  const { a, b } = pair(root);
  revoke(a, { verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" }, ["mcp:one", "mcp:two", "mcp:four"]);
  git(a, "commit", "-qam", "agentcfg: give four");
  git(a, "push", "-q");
  revoke(b, { verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" }, ["mcp:one"]);
  git(b, "commit", "-qam", "agentcfg: revoke two");
  const localRule = rules(b)[0]!;
  const text = readFileSync(join(b, "agentcfg.toml"), "utf8");
  writeFileSync(join(b, "agentcfg.toml"), addRule(removeRule(text, localRule.id!), { ...localRule, items: ["mcp:one", "mcp:three"] }).text);
  git(b, "commit", "-qam", "agentcfg: give three");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(rules(b)).toHaveLength(1);
  expect([...rules(b)[0]!.items].sort()).toEqual(["mcp:four", "mcp:one", "mcp:three"]);
}, 30_000);

it("does not apply an explicit rule's item edit to another explicit rule", async () => {
  const root = tempDir();
  const seed = `[targets]\neverywhere = { repos = "*" }\n\n[[rule]]\nid = "a"\ngive = ["mcp:one", "mcp:two"]\nto = "everywhere"\n\n[[rule]]\nid = "b"\ngive = ["mcp:one", "mcp:three"]\nto = "everywhere"\n`;
  const { a, b } = pair(root, seed);
  writeFileSync(join(a, "agentcfg.toml"), removeRule(seed, "a"));
  git(a, "commit", "-qam", "agentcfg: remove a");
  git(a, "push", "-q");
  writeFileSync(join(b, "agentcfg.toml"), seed.replace('"mcp:one", "mcp:two"', '"mcp:two"'));
  git(b, "commit", "-qam", "agentcfg: revoke one from a");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(rules(b)).toEqual([{ id: "b", verb: "give", items: ["mcp:one", "mcp:three"], to: "everywhere" }]);
}, 30_000);

it("replays a last-item revoke against a remotely edited id-less rule", async () => {
  const root = tempDir();
  const { a, b } = pair(root, policy(["mcp:one"]));
  setRule(a, ["mcp:one", "mcp:two"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:two");
  git(a, "push", "-q");
  writeFileSync(join(b, "agentcfg.toml"), '[targets]\neverywhere = { repos = "*" }\n');
  git(b, "commit", "-qam", "agentcfg: revoke mcp:one");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(rules(b).flatMap((r) => r.items)).toEqual(["mcp:two"]);
}, 30_000);

// Two rules can share a verb and target (src/commands/items.ts writes each command's rule
// separately). When the remote also changed that group, no rule can be identified for the edit,
// so the replay refuses and reports instead of silently dropping the revocation.
it("replay refuses an item edit it cannot place among several rules", async () => {
  const root = tempDir();
  const two = `${policy(["mcp:one", "mcp:two"])}\n[[rule]]\ngive = ["mcp:three"]\nto = "everywhere"\n`;
  const bare = remote(root, two);
  const a = join(root, "a");
  const b = join(root, "b");
  for (const clone of [a, b]) {
    git(root, "clone", "-q", bare, clone);
    git(clone, "config", "user.name", "test");
    git(clone, "config", "user.email", "test@example.com");
  }
  const rewrite = (clone: string, items: string[]) => {
    const text = readFileSync(join(clone, "agentcfg.toml"), "utf8");
    writeFileSync(join(clone, "agentcfg.toml"), addRule(removeRule(text, ruleId({ verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" })), {
      verb: "give", items, to: "everywhere",
    }).text);
  };

  rewrite(a, ["mcp:one", "mcp:two", "mcp:five"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:five");
  git(a, "push", "-q");

  rewrite(b, ["mcp:one"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:two");
  const local = git(b, "rev-parse", "HEAD");
  const edit = readFileSync(join(b, "agentcfg.toml"), "utf8");

  expect((await pull(b)).state).toBe("diverged");
  expect(git(b, "rev-parse", "HEAD")).toBe(local);
  expect(readFileSync(join(b, "agentcfg.toml"), "utf8")).toBe(edit);
  expect(git(b, "status", "--porcelain")).toBe("");
}, 30_000);

it("replay places a revoke by the rule's pre-edit id when several rules share a verb and target", async () => {
  const root = tempDir();
  const seed = `${policy(["mcp:one", "mcp:two"])}\n[[rule]]\ngive = ["mcp:three"]\nto = "everywhere"\n`;
  const { a, b } = pair(root, seed);
  revoke(a, { verb: "give", items: ["mcp:three"], to: "everywhere" }, ["mcp:three", "mcp:four"]);
  git(a, "commit", "-qam", "agentcfg: give mcp:four");
  git(a, "push", "-q");
  revoke(b, { verb: "give", items: ["mcp:one", "mcp:two"], to: "everywhere" }, ["mcp:one"]);
  git(b, "commit", "-qam", "agentcfg: revoke mcp:two");

  expect((await pull(b)).state).not.toBe("diverged");
  expect(rules(b).map((r) => [...r.items].sort()).sort()).toEqual([["mcp:four", "mcp:three"], ["mcp:one"]]);
}, 30_000);
