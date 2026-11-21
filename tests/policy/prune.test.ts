import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { redundantRuleItems } from "../../src/policy/prune.js";

const BASE = `[mcp.maestro]
url = "https://maestro.example.com/mcp"

[sources.sp]
repo = "https://github.com/acme/sp"
pin  = "0000000000000000000000000000000000000000"

[targets]
everywhere = { repos = "*" }
acme       = { repos = "github.com/acme/*" }
billing    = { repos = "github.com/acme/billing" }
`;

const rule = (id: string, verb: string, items: string[], to: string) =>
  `\n[[rule]]\nid = "${id}"\n${verb} = ${JSON.stringify(items)}\nto = ${to.startsWith("{") ? to : JSON.stringify(to)}\n`;

const pruned = (rules: string, keep?: string) =>
  redundantRuleItems(parsePolicy(BASE + rules, ["pr", "notes"]).policy, keep).map((x) => `${x.id}:${x.item}`);

describe("redundantRuleItems", () => {
  it.each([
    {
      name: "a give that a deny shadows for every agent it names",
      rules: rule("r-1", "give", ["mcp:maestro", "skill:pr"], '{ agents = ["pi"] }') + rule("r-2", "give", ["mcp:maestro"], "everywhere") + rule("r-3", "deny", ["mcp:maestro"], '{ agents = ["pi"] }'),
      want: ["r-1:mcp:maestro"],
    },
    {
      name: "a source given, denied for one agent, then denied everywhere",
      rules: rule("r-1", "give", ["source:sp"], "everywhere") + rule("r-2", "deny", ["source:sp"], '{ agents = ["codex"] }') + rule("r-3", "deny", ["source:sp"], "everywhere"),
      want: ["r-1:source:sp", "r-2:source:sp"],
    },
    {
      name: "the older of two identical grants",
      rules: rule("r-1", "give", ["skill:pr"], "billing") + rule("r-2", "give", ["skill:pr"], "acme"),
      want: ["r-1:skill:pr"],
    },
    {
      name: "nothing in a give limited by an only",
      rules: rule("r-1", "give", ["skill:pr"], "everywhere") + rule("r-2", "only", ["skill:pr"], '{ agents = ["claude"] }'),
      want: [],
    },
    {
      name: "nothing in a deny no give reaches, since it keeps capture from adopting the item",
      rules: rule("r-1", "deny", ["skill:notes"], "everywhere"),
      want: [],
    },
    {
      name: "nothing in the give of a retired skill, which keeps its placement for a return",
      rules: rule("r-1", "give", ["skill:notes"], "everywhere") + '\n[skills.notes]\nlifecycle = "retired"\n',
      want: [],
    },
    {
      name: "nothing in a repo grant a glob deny does not cover",
      rules: rule("r-1", "give", ["skill:pr"], '{ repos = "github.com/other/app" }') + rule("r-2", "deny", ["skill:pr"], "acme"),
      want: [],
    },
  ])("drops $name", ({ rules, want }) => {
    expect(pruned(rules)).toEqual(want);
  });

  it("never drops the rule a command just wrote", () => {
    const rules = rule("r-1", "give", ["skill:pr"], "everywhere") + rule("r-2", "give", ["skill:pr"], "billing");
    expect(pruned(rules)).toEqual(["r-2:skill:pr"]);
    expect(pruned(rules, "r-2")).toEqual([]);
  });
});
