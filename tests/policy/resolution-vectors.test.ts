import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { explain, visible } from "../../src/policy/resolve.js";

// The differential vectors printed by lean/Model/PolicyResolution.lean. The Lean model proves the visibility
// contract for every rule set in its bound and prints these rows; this test runs the same rows through the
// TypeScript resolver so the proof describes the code rather than only the model.

interface Vector {
  name: string;
  policy: string;
  agent: string;
  repo: string | null;
  visible: boolean;
}

const RULE = (body: string) => `[targets]\nall = { repos = "*" }\n${body}`;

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
];

describe("the resolver agrees with the PolicyResolution vectors", () => {
  it.each(vectors)("$name", ({ policy, agent, repo, visible: want }) => {
    const { policy: parsed, errors } = parsePolicy(policy, ["itA"]);
    expect(errors).toEqual([]);
    expect(visible(parsed, "skill:itA", agent, repo)).toBe(want);
    expect(explain(parsed, "skill:itA", agent, repo).visible).toBe(want);
  });

  it("reports a retired skill as retired", () => {
    const { policy } = parsePolicy(vectors.find((v) => v.name === "retired")!.policy, ["itA"]);
    expect(explain(policy, "skill:itA", "a0", null).retired).toBe(true);
  });
});
