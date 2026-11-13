import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective, explain, visible } from "../../src/policy/resolve.js";

// The differential vectors printed by lean/Model/PolicyResolution.lean. The Lean model proves the visibility
// contract for every rule set in its bound and prints these rows; this test runs the same rows through the
// TypeScript resolver so the proof describes the code rather than only the model.

interface Vector {
  name: string;
  policy: string;
  item?: string;
  agent: string;
  repo: string | null;
  visible: boolean;
}

const RULE = (body: string) => `[targets]\nall = { repos = "*" }\n${body}`;
const SOURCE = (pick: string[], body: string) =>
  RULE(`[sources.g0]\nrepo = "file:///x"\npin = "${"a".repeat(40)}"\npick = ${JSON.stringify(pick)}\n${body}`);
const OFF = `[[rule]]\ndeny = ["source:g0"]\nto = "all"\n`;

const vectors: Vector[] = [
  {
    name: "give-matches",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n`),
    agent: "a0", repo: null, visible: true,
  },
  { name: "no-rules", policy: `[targets]\nall = { repos = "*" }\n`, agent: "a0", repo: null, visible: false },
  {
    name: "two-only-one-failing",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n[[rule]]\nonly = ["skill:itA"]\nto = { agents = ["a0"] }\n[[rule]]\nonly = ["skill:itA"]\nto = { agents = ["a0"], repos = "r1" }\n`),
    agent: "a0", repo: null, visible: false,
  },
  {
    name: "two-only-both-matching",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n[[rule]]\nonly = ["skill:itA"]\nto = { agents = ["a0"] }\n[[rule]]\nonly = ["skill:itA"]\nto = { agents = ["a0"], repos = "r0" }\n`),
    agent: "a0", repo: "r0", visible: true,
  },
  {
    name: "deny-with-give",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n[[rule]]\ndeny = ["skill:itA"]\nto = { agents = ["a0"], repos = "r0" }\n`),
    agent: "a0", repo: "r0", visible: false,
  },
  {
    name: "agent-scoped-give-owner",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n`),
    agent: "a0", repo: null, visible: true,
  },
  {
    name: "agent-scoped-give-other",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n`),
    agent: "a1", repo: null, visible: false,
  },
  {
    name: "repo-scoped-give-in-repo",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"], repos = "r0" }\n`),
    agent: "a0", repo: "r0", visible: true,
  },
  {
    name: "repo-scoped-give-other-repo",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"], repos = "r0" }\n`),
    agent: "a0", repo: "r1", visible: false,
  },
  {
    name: "repo-scoped-give-user-scope",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"], repos = "r0" }\n`),
    agent: "a0", repo: null, visible: false,
  },
  {
    name: "retired",
    policy: RULE(`[skills]\nitA = { lifecycle = "retired" }\n[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"] }\n`),
    agent: "a0", repo: null, visible: false,
  },
  {
    name: "star-pattern-other-repo",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"], repos = "*" }\n`),
    agent: "a0", repo: "r1", visible: true,
  },
  {
    name: "star-pattern-user-scope",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a0"], repos = "*" }\n`),
    agent: "a0", repo: null, visible: true,
  },
  {
    name: "missing-repos-means-star",
    policy: RULE(`[[rule]]\ngive = ["skill:itA"]\nto = { agents = ["a1"] }\n`),
    agent: "a1", repo: "r1", visible: true,
  },
  {
    name: "source-give-member",
    policy: SOURCE(["itA", "itB"], `[[rule]]\ngive = ["source:g0"]\nto = "all"\n`),
    agent: "a0", repo: null, visible: true,
  },
  {
    name: "source-off-hides-member",
    policy: SOURCE(["itA", "itB"], `[[rule]]\ngive = ["source:g0"]\nto = "all"\n${OFF}`),
    agent: "a0", repo: null, visible: false,
  },
  {
    name: "source-skill-deny-sibling",
    policy: SOURCE(["itA", "itB"], `[[rule]]\ngive = ["source:g0"]\nto = "all"\n[[rule]]\ndeny = ["skill:itA"]\nto = "all"\n`),
    item: "skill:itB", agent: "a0", repo: null, visible: true,
  },
  {
    name: "source-off-leaves-nonmember",
    policy: SOURCE(["itA"], `[[rule]]\ngive = ["skill:itB"]\nto = "all"\n${OFF}`),
    item: "skill:itB", agent: "a0", repo: null, visible: true,
  },
];

describe("the resolver agrees with the PolicyResolution vectors", () => {
  it.each(vectors)("$name", ({ policy, item = "skill:itA", agent, repo, visible: want }) => {
    const { policy: parsed, errors } = parsePolicy(policy, ["itA", "itB"]);
    expect(errors).toEqual([]);
    expect(visible(parsed, item, agent, repo)).toBe(want);
    expect(explain(parsed, item, agent, repo).visible).toBe(want);
  });

  it("reports a retired skill as retired", () => {
    const { policy } = parsePolicy(vectors.find((v) => v.name === "retired")!.policy, ["itA"]);
    expect(explain(policy, "skill:itA", "a0", null).retired).toBe(true);
  });
});

describe("plugin items manage only the cells a rule matches", () => {
  const P = (body: string) => `[[rule]]\n${body}\n`;
  const DENY_R0 = P('deny = ["plugin:foo"]\nto = { repos = "r0" }');
  const GIVE_R0 = P('give = ["plugin:foo"]\nto = { repos = "r0" }');
  const ONLY_CLAUDE = P('only = ["plugin:foo"]\nto = { agents = ["claude"] }');
  const GIVE_ALL = P('give = ["plugin:foo"]\nto = { repos = "*" }');
  it.each([
    ["no rule", "", "claude", null, "observed"],
    ["repo deny, in the repo", DENY_R0, "claude", "r0", "off"],
    ["repo deny, user scope", DENY_R0, "claude", null, "observed"],
    ["repo deny, other repo", DENY_R0, "claude", "r1", "observed"],
    ["repo give, in the repo", GIVE_R0, "codex", "r0", "on"],
    ["repo give, user scope", GIVE_R0, "codex", null, "observed"],
    ["repo give, other repo", GIVE_R0, "codex", "r1", "observed"],
    ["only claude, codex", ONLY_CLAUDE, "codex", null, "off"],
    ["only claude, pi", ONLY_CLAUDE, "pi", "r0", "off"],
    ["only claude, claude", ONLY_CLAUDE, "claude", null, "observed"],
    ["only claude with a give, claude", ONLY_CLAUDE + GIVE_ALL, "claude", null, "on"],
    ["only claude with a give, codex", ONLY_CLAUDE + GIVE_ALL, "codex", null, "off"],
  ] as const)("%s", (_n, body, agent, repo, want) => {
    const { policy, errors } = parsePolicy(body, []);
    expect(errors).toEqual([]);
    const e = explain(policy, "plugin:foo", agent, repo);
    expect({ visible: e.visible, observed: e.observed === true }).toEqual({ visible: want === "on", observed: want === "observed" });
    expect(effective(policy, agent, repo).plugins).toEqual({ on: want === "on" ? ["foo"] : [], off: want === "off" ? ["foo"] : [] });
  });
});
