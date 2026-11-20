import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addRule, defineItem, dropItem, removeMcp, removeRule, ruleId, setMcpIgnore, stripExternal, upsertTarget, writeSource } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import type { Rule, SourceFields } from "../../src/policy/types.js";

const contract = readFileSync(new URL("../fixtures/agentcfg.toml", import.meta.url), "utf8");
const library = [
  "pr", "grill-with-docs", "code-review-checks", "to-spec", "brand-guidelines",
  "webapp-testing", "theme-factory", "bug-report",
  "frontend-design", "writing-skills", "datadog-search", "executing-plans", "newskill",
];
const parse = (text: string) => parsePolicy(text, library);

// every edit goes through here so each result is checked to re-parse cleanly
function edited(before: string, run: () => string): string {
  expect(parse(before).errors).toEqual([]);
  const after = run();
  expect(parse(after).errors).toEqual([]);
  return after;
}

function insertion(before: string, after: string): string {
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  let s = 0;
  while (s < before.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  expect(p + s).toBeGreaterThanOrEqual(before.length);
  return after.slice(p, after.length - s);
}

const rule: Rule = { verb: "give", items: ["skill:newskill"], to: "billing" };

describe("addRule", () => {
  it("adding a rule leaves every other byte unchanged", () => {
    const { text, id } = addRule(contract, rule);
    edited(contract, () => text);
    const added = insertion(contract, text);
    expect(added).toContain('give = ["skill:newskill"]');
    expect(added).toContain(`id = "${id}"`);
    expect(text.indexOf(added)).toBeGreaterThan(contract.indexOf('use_plugin = ["skill:executing-plans"]'));
    expect(text.indexOf(added)).toBeLessThan(text.indexOf("[exports]"));
    const reparsed = parse(text).policy.rules;
    expect(reparsed).toHaveLength(8);
    expect(reparsed[7]).toMatchObject({ id, verb: "give", items: ["skill:newskill"], to: "billing" });
    expect(id).toBe(ruleId(rule));
  });

  it("re-adding an identical rule is a no-op", () => {
    const first = addRule(contract, rule);
    const again = addRule(first.text, { ...rule, items: [...rule.items] });
    expect(again).toEqual(first);
    const existing = addRule(contract, { verb: "give", items: ["bundle:core"], to: "everywhere" });
    expect(existing.text).toBe(contract);
    expect(existing.id).toBe(ruleId({ verb: "give", items: ["bundle:core"], to: "everywhere" }));
  });

  it("writes an inline target and inserts before external when no rules exist", () => {
    const noRules = contract.slice(0, contract.indexOf("# 3 ")) + contract.slice(contract.indexOf("# 4 "));
    const inline: Rule = { verb: "deny", items: ["mcp:exa"], to: { agents: ["claude"], repos: "github.com/friend/side-project" } };
    const { text } = addRule(edited(noRules, () => noRules), inline);
    edited(noRules, () => text);
    expect(text.indexOf("[[rule]]")).toBeLessThan(text.indexOf("# 4 "));
    expect(parse(text).policy.rules[0]).toMatchObject({ verb: "deny", to: inline.to });
  });

  it("emits no bare LF when inserting into a CRLF file", () => {
    const spaced = contract.replace("[[rule]]\nuse_plugin", "\n[[rule]]\nuse_plugin").replace(/\n/g, "\r\n");
    const { text } = addRule(spaced, rule);
    expect(text).toContain("\r\n\r\n[[rule]]\r\nid");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    const ext = stripExternal(contract.replace(/\n/g, "\r\n"));
    expect(ext.replace(/\r\n/g, "")).not.toContain("\n");
    expect(parse(text).errors).toEqual([]);
  });

  it("derives the same id regardless of item order and key order", () => {
    const a = ruleId({ verb: "give", items: ["skill:pr", "skill:to-spec"], to: { repos: "x", agents: ["pi"] } });
    const b = ruleId({ verb: "give", items: ["skill:to-spec", "skill:pr"], to: { agents: ["pi"], repos: ["x"] } });
    expect(a).toBe(b);
    expect(a).toMatch(/^r-[0-9a-f]{8}$/);
  });
});

describe("removeRule", () => {
  it("removing a rule by id", () => {
    const { text, id } = addRule(contract, rule);
    expect(edited(text, () => removeRule(text, id))).toBe(contract);
  });

  it("matches a derived id on a rule without an explicit id and leaves the rest alone", () => {
    const id = ruleId({ verb: "only", items: ["mcp:datadog"], to: "pi-only" });
    const after = edited(contract, () => removeRule(contract, id));
    expect(after).toBe(contract.replace('[[rule]]\nonly = ["mcp:datadog"]\nto   = "pi-only"\n', ""));
    expect(parse(after).policy.rules).toHaveLength(6);
  });

  it("throws on an unknown id", () => {
    expect(() => removeRule(contract, "r-00000000")).toThrow(/r-00000000/);
  });
});

describe("upsertTarget", () => {
  it("appends a new target to [targets] and replaces an existing one in place", () => {
    const added = edited(contract, () => upsertTarget(contract, "ledger", { repos: "github.com/acme/ledger" }));
    expect(insertion(contract, added)).toBe('ledger      = { repos = "github.com/acme/ledger" }\n');
    expect(added.indexOf("ledger      =")).toBeLessThan(added.indexOf("# 3 "));

    const replaced = edited(contract, () => upsertTarget(contract, "agent-repos", { repos: ["github.com/a/b"], agents: ["pi"] }));
    expect(replaced).toContain('agent-repos = { repos = ["github.com/a/b"], agents = ["pi"] }\n');
    expect(replaced).not.toContain("billing-worker\",\n");
    expect(replaced).toContain('billing      = { repos = "github.com/acme/billing-worker" }');
    expect(parse(replaced).policy.targets["agent-repos"]).toEqual({ repos: ["github.com/a/b"], agents: ["pi"] });
  });

  it("keeps a trailing comment and creates [targets] in position when absent", () => {
    const withComment = contract.replace('pi-only     = { agents = ["pi"] }', 'pi-only     = { agents = ["pi"] }  # keep');
    expect(upsertTarget(withComment, "pi-only", { agents: ["pi", "codex"] })).toContain('{ agents = ["pi", "codex"] }  # keep');
    const none = contract.replace(/# 2 · Targets[\s\S]*?\n\n/, "").replace(/\[\[rule\]\][\s\S]*?\n\n\[exports\]/, "[exports]");
    const text = upsertTarget(none, "x", { repos: "*" });
    expect(text.indexOf("[targets]")).toBeGreaterThan(text.indexOf("[agents.opencode]"));
    expect(text.indexOf("[targets]")).toBeLessThan(text.indexOf("[exports]"));
    expect(parse(text).policy.targets["x"]).toEqual({ repos: "*" });
  });
});

describe("defineItem", () => {
  it("adds a skill entry and replaces an existing one in place", () => {
    const added = edited(contract, () => defineItem(contract, "skill:newskill", { invocation: "manual" }));
    expect(insertion(contract, added)).toBe('newskill       = { invocation = "manual" }\n');
    const changed = edited(contract, () => defineItem(contract, "skill:writing-skills", { lifecycle: "retired", since: "2027-01-01" }));
    expect(parse(changed).policy.skills["writing-skills"]).toEqual({ lifecycle: "retired", since: "2027-01-01" });
  });

  it("adds and replaces a bundle", () => {
    const added = edited(contract, () => defineItem(contract, "bundle:extra", ["pr", "to-spec"]));
    expect(insertion(contract, added)).toBe('extra       = ["pr", "to-spec"]\n');
    const changed = edited(contract, () => defineItem(contract, "bundle:core", ["pr"]));
    expect(parse(changed).policy.bundles["core"]).toEqual(["pr"]);
  });

  it("adds an mcp table after the last mcp table and rewrites one keeping comments on kept keys", () => {
    const added = edited(contract, () => defineItem(contract, "mcp:notion", { url: "https://mcp.notion.com/mcp" }));
    expect(added.replace('\n[mcp.notion]\nurl = "https://mcp.notion.com/mcp"\n', "")).toBe(contract);
    expect(added.indexOf("[mcp.notion]")).toBeLessThan(added.indexOf("[bundles]"));
    expect(added.indexOf("[mcp.notion]")).toBeGreaterThan(added.indexOf("[mcp.atlas]"));

    const changed = edited(contract, () =>
      defineItem(contract, "mcp:datadog", { command: "node", args: ["x.js"], env: ["DATADOG_TOKEN"] }));
    expect(changed).toContain('env     = ["DATADOG_TOKEN"]            # names only');
    expect(parse(changed).policy.mcp["datadog"]).toEqual({ command: "node", args: ["x.js"], env: ["DATADOG_TOKEN"] });
  });

  it("creates a missing section in numbered position", () => {
    const bare = '# 1 · Definitions\n[mcp.a]\nurl = "https://a.test"\n\n# 2 · Targets\n[targets]\nx = { repos = "*" }\n';
    const text = edited(bare, () => defineItem(bare, "skill:newskill", {}));
    expect(text.indexOf("[skills]")).toBeLessThan(text.indexOf("[mcp.a]"));
    expect(parse(text).policy.skills["newskill"]).toEqual({});
  });
});

describe("stripExternal", () => {
  const head = contract.slice(0, contract.indexOf("# 4 "));
  const rule = '[[rule]]\ngive = ["bundle:core"]\nto   = "billing"\n';

  it.each([
    ["the trailing section", contract, head.replace(/\n+$/, "\n")],
    ["a section with a rule below it", `${contract}\n${rule}`, `${head}${rule}`],
    ["a block below a hand-written table", `${head}${rule}\n[external."plugin:z"]\nagents = ["pi"]\nprovides = []\n`, `${head}${rule}`],
  ])("removes %s and is idempotent", (_n, before, after) => {
    const once = edited(before, () => stripExternal(before));
    expect(once).toBe(after);
    expect(stripExternal(once)).toBe(once);
  });

  it("returns a policy without the section unchanged", () => {
    expect(stripExternal(head)).toBe(head);
  });
});

describe("writeSource", () => {
  const sha = (c: string) => c.repeat(40);
  const def: SourceFields = {
    repo: "https://github.com/obra/superpowers", ref: "main", follow: false, pin: sha("a"), skillsPath: "skills",
    modes: { claude: "native", codex: "flat" }, native: { claude: "superpowers@claude-plugins-official" }, adopt: false,
  };
  const blockOf = (text: string) => /\[sources\.matt\][^[]*/.exec(text)?.[0] ?? "";
  const outside = (text: string) => text.replace(/\[sources\.matt\][^[]*/, "");
  const added = edited(contract, () => writeSource(contract, "matt", def));

  it.each([
    ["adds a source", () => added, { matt: { ...def, skills: null } }],
    ["changes only the pin", () => writeSource(added, "matt", { ...def, pin: sha("b") }), { matt: { ...def, pin: sha("b"), skills: null } }],
    ["adopt and pick round trip", () => writeSource(added, "matt", { ...def, adopt: true, pick: ["grilling"] }), { matt: { ...def, adopt: true, pick: ["grilling"], skills: ["grilling"] } }],
    ["follow round trips", () => writeSource(added, "matt", { ...def, follow: true }), { matt: { ...def, follow: true, skills: null } }],
    ["removes a source", () => writeSource(added, "matt", null), {}],
  ])("%s", (_n, run, expected) => {
    expect(parse(edited(contract, run)).policy.sources).toEqual(expected);
  });

  it("leaves every byte outside the block unchanged on add and remove", () => {
    expect(outside(added).replace(/\n+/g, "\n")).toBe(contract.replace(/\n+/g, "\n"));
    expect(writeSource(added, "matt", null)).toBe(contract);
    const pinned = writeSource(added, "matt", { ...def, pin: sha("b") });
    expect(outside(pinned)).toBe(outside(added));
    expect(blockOf(pinned)).toContain(sha("b"));
  });

  it("places [sources] after [bundles] and before [targets]", () => {
    expect(added.indexOf("[sources.matt]")).toBeGreaterThan(added.indexOf("[bundles]"));
    expect(added.indexOf("[sources.matt]")).toBeLessThan(added.indexOf("[targets]"));
  });
});

describe("dropItem", () => {
  const base = '[targets]\nall = { repos = "*" }\n\n[[rule]]\nid = "keep"\ngive = ["source:x", "skill:pr"]\nto = "all"\n\n[[rule]]\nid = "gone"\ngive = ["source:x"]\nto = "all"\n';
  const sources = '[sources.x]\nrepo = "https://github.com/o/r"\npin = "' + "a".repeat(40) + '"\n\n';

  it("removes the item from a multi-item rule and deletes a rule left empty", () => {
    const text = dropItem(sources + base, "source:x");
    const { policy, errors } = parsePolicy(text, ["pr"]);
    expect(errors).toEqual([]);
    expect(policy.rules).toEqual([{ id: "keep", verb: "give", items: ["skill:pr"], to: "all" }]);
    expect(text).not.toContain("gone");
  });
});

describe("setMcpIgnore", () => {
  const head = '[agents.codex.mcp]\nformat = "codex-toml"\n';
  it.each([
    ["adds a table", "", ["node_repl"], true, '[agents.codex.mcp]\nignore = ["node_repl"]\n'],
    ["extends a list beside other keys", `${head}ignore = ["a"]\n`, ["a", "b"], true, `${head}ignore = ["a", "b"]\n`],
    ["drops the key and an emptied table", '[agents.codex.mcp]\nignore = ["a"]\n', [], true, ""],
    ["keeps an emptied table when asked", '[agents.codex.mcp]\nignore = ["a"]\n', [], false, "[agents.codex.mcp]\n"],
    ["keeps other keys when the list empties", `${head}ignore = ["a"]\n`, [], true, head],
  ])("%s", (_n, text, names, dropEmpty, expected) => {
    expect(setMcpIgnore(text, "codex", names, dropEmpty)).toBe(expected);
    expect(parsePolicy(expected, []).errors).toEqual([]);
  });

  it("refuses an inline mcp table it cannot edit in place", () => {
    expect(() => setMcpIgnore('[agents.codex]\nmcp = { file = "x" }\n', "codex", ["a"], true)).toThrow(/inline/);
  });
});

describe("removeMcp", () => {
  it("removes the server table and its native sub-tables and leaves the others", () => {
    const keep = '[mcp.other]\ncommand = "o"\n';
    const text = `${keep}\n[mcp.cu]\ncommand = "cu"\n\n[mcp.cu.native.codex]\nstartup_timeout_sec = 5\n`;
    expect(removeMcp(text, "cu")).toBe(keep);
  });
});
