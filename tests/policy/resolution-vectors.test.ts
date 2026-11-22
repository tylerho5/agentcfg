import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { explain, visible } from "../../src/policy/resolve.js";

// The differential vectors of lean/Model/PolicyResolution.lean, each written as the entry with the same
// visibility, so the rows that tie the proof to the code keep running through the TypeScript resolver.

interface Vector {
  name: string;
  policy: string;
  item?: string;
  agent: string;
  repo: string | null;
  visible: boolean;
}

const R0 = "github.com/o/r0";
const R1 = "github.com/o/r1";
const ITA = (entry: string) => `[skills]\nitA = ${entry}\n`;
const SOURCE = (pick: string[], reach: string, rest = "") =>
  `[sources.g0]\nrepo = "file:///x"\npin = "${"a".repeat(40)}"\npick = ${JSON.stringify(pick)}\n${reach}${rest}`;

const vectors: Vector[] = [
  { name: "give-matches", policy: ITA('{ agents = ["a0"] }'), agent: "a0", repo: null, visible: true },
  { name: "no-rules", policy: "", agent: "a0", repo: null, visible: false },
  { name: "two-only-one-failing", policy: ITA(`{ agents = ["a0"], repos = ["${R1}"] }`), agent: "a0", repo: null, visible: false },
  { name: "two-only-both-matching", policy: ITA(`{ agents = ["a0"], repos = ["${R0}"] }`), agent: "a0", repo: R0, visible: true },
  { name: "deny-with-give", policy: ITA(`{ agents = ["a0"], repos = { except = ["${R0}"] } }`), agent: "a0", repo: R0, visible: false },
  { name: "agent-scoped-give-owner", policy: ITA('{ agents = ["a0"] }'), agent: "a0", repo: null, visible: true },
  { name: "agent-scoped-give-other", policy: ITA('{ agents = ["a0"] }'), agent: "a1", repo: null, visible: false },
  { name: "repo-scoped-give-in-repo", policy: ITA(`{ agents = ["a0"], repos = ["${R0}"] }`), agent: "a0", repo: R0, visible: true },
  { name: "repo-scoped-give-other-repo", policy: ITA(`{ agents = ["a0"], repos = ["${R0}"] }`), agent: "a0", repo: R1, visible: false },
  { name: "repo-scoped-give-user-scope", policy: ITA(`{ agents = ["a0"], repos = ["${R0}"] }`), agent: "a0", repo: null, visible: false },
  { name: "retired", policy: ITA('{ lifecycle = "retired" }'), agent: "a0", repo: null, visible: false },
  { name: "all-repos-other-repo", policy: ITA('{ agents = ["a0"], repos = "all" }'), agent: "a0", repo: R1, visible: true },
  { name: "all-repos-user-scope", policy: ITA('{ agents = ["a0"], repos = "all" }'), agent: "a0", repo: null, visible: true },
  { name: "omitted-repos-means-all", policy: ITA('{ agents = ["a1"] }'), agent: "a1", repo: R1, visible: true },
  { name: "source-give-member", policy: SOURCE(["itA", "itB"], ""), agent: "a0", repo: null, visible: true },
  { name: "source-off-hides-member", policy: SOURCE(["itA", "itB"], "agents = []\n"), agent: "a0", repo: null, visible: false },
  { name: "source-skill-exclude-sibling", policy: SOURCE(["itA", "itB"], 'exclude = ["itA"]\n'), item: "skill:itB", agent: "a0", repo: null, visible: true },
  { name: "source-off-leaves-nonmember", policy: SOURCE(["itA"], "agents = []\n", "[skills]\nitB = {}\n"), item: "skill:itB", agent: "a0", repo: null, visible: true },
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
