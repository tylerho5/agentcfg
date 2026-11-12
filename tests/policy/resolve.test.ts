import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective, expandItems, explain, matrix, sourcesOf, visible } from "../../src/policy/resolve.js";
import type { Policy } from "../../src/policy/types.js";

const contract = readFileSync(new URL("../fixtures/agentcfg.toml", import.meta.url), "utf8");
const library = [
  "pr", "grill-with-docs", "code-review-checks", "to-spec", "brand-guidelines",
  "webapp-testing", "theme-factory", "bug-report",
  "frontend-design", "writing-skills", "datadog-search", "executing-plans",
];
const policy = parsePolicy(contract, library).policy;

const BILLING = "github.com/acme/billing-worker";
const FLOW = "github.com/acme/acme-flow";
const FLY = "github.com/friend/side-project";
const agents = ["claude", "pi", "codex"];

const shuffled = <T>(xs: T[], seed: number): T[] => {
  const out = [...xs];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

describe("visible: spec tables", () => {
  const cases: [string, string, string, [boolean, boolean, boolean]][] = [
    ["billing-worker", BILLING, "skill:pr", [true, true, true]],
    ["billing-worker", BILLING, "skill:webapp-testing", [true, true, true]],
    ["billing-worker", BILLING, "mcp:datadog", [false, false, false]],
    ["billing-worker", BILLING, "mcp:atlas", [true, true, true]],
    ["acme-flow", FLOW, "skill:webapp-testing", [false, false, false]],
    ["acme-flow", FLOW, "mcp:atlas", [true, true, true]],
    ["side-project", FLY, "mcp:datadog", [false, true, false]],
    ["side-project", FLY, "skill:executing-plans", [false, false, false]],
  ];
  it.each(cases)("%s %s", (_n, repo, item, expected) => {
    expect(agents.map((a) => visible(policy, item, a, repo))).toEqual(expected);
  });

  it("user scope matches only repos = * targets", () => {
    expect(visible(policy, "skill:pr", "claude", null)).toBe(true);
    expect(visible(policy, "mcp:atlas", "claude", null)).toBe(false);
  });

  it("retired skills are never visible", () => {
    const p: Policy = { ...policy, rules: [...policy.rules, { verb: "give", items: ["skill:writing-skills"], to: "everywhere" }] };
    expect(visible(p, "skill:writing-skills", "claude", BILLING)).toBe(false);
    expect(explain(p, "skill:writing-skills", "claude", BILLING)).toMatchObject({ visible: false, retired: true });
  });
});

describe("deny", () => {
  it("overrides a matching give for the named agent only", () => {
    const p: Policy = {
      ...policy,
      rules: [...policy.rules, { verb: "deny", items: ["mcp:atlas"], to: { agents: ["claude"], repos: FLOW } }],
    };
    expect(agents.map((a) => visible(p, "mcp:atlas", a, FLOW))).toEqual([false, true, true]);
    expect(agents.map((a) => visible(p, "mcp:atlas", a, BILLING))).toEqual([true, true, true]);
  });
});

describe("use_plugin (raw rule match, before per-agent plugin support)", () => {
  it("lists skill:executing-plans for every agent in side-project only", () => {
    for (const a of agents) expect(effective(policy, a, FLY).usePlugin).toEqual(["skill:executing-plans"]);
    for (const r of [BILLING, FLOW, null]) expect(effective(policy, "claude", r).usePlugin).toEqual([]);
  });
});

describe("rule order never matters", () => {
  const repos = [BILLING, FLOW, FLY, null];
  it.each([1, 2, 3, 4, 5])("seed %i", (seed) => {
    const p: Policy = { ...policy, rules: shuffled(policy.rules, seed) };
    for (const a of agents) for (const r of repos) expect(effective(p, a, r)).toEqual(effective(policy, a, r));
    expect(explain(p, "skill:webapp-testing", "claude", FLOW)).toEqual(explain(policy, "skill:webapp-testing", "claude", FLOW));
    expect(explain(p, "skill:webapp-testing", "claude", BILLING)).toEqual(explain(policy, "skill:webapp-testing", "claude", BILLING));
  });
});

describe("explain", () => {
  it("names the only-rule and the blocked bundle grant for webapp-testing in acme-flow", () => {
    const e = explain(policy, "skill:webapp-testing", "claude", FLOW);
    expect(e.visible).toBe(false);
    expect(e.decidedBy).toMatchObject([{ verb: "only", to: "billing" }]);
    expect(e.blockedGrants).toMatchObject([{ verb: "give", to: "agent-repos" }]);
    expect(e.decidedBy[0]!.id).toMatch(/^r-[0-9a-f]{8}$/);
  });

  it("lists both deciding rules when visible", () => {
    const e = explain(policy, "skill:webapp-testing", "pi", BILLING);
    expect(e.decidedBy.map((r) => r.verb).sort()).toEqual(["give", "only"]);
    expect(e.blockedGrants).toEqual([]);
  });

  it("returns the external entry that provides the item", () => {
    expect(explain(policy, "skill:org-skills:executing-plans", "claude", FLY).external).toMatchObject({ id: "plugin:org-skills" });
  });

  it("flags an mcp item with no definition", () => {
    expect(explain(policy, "mcp:exa", "pi", FLY)).toMatchObject({ visible: true, undefinedMcp: true });
  });
});

describe("effective", () => {
  it("lists sorted visible skills and mcp, and use_plugin items", () => {
    expect(effective(policy, "pi", FLY)).toEqual({
      skills: ["brand-guidelines", "code-review-checks", "grill-with-docs", "pr", "to-spec"],
      mcp: ["context7", "datadog", "exa"],
      usePlugin: ["skill:executing-plans"],
      undefinedMcp: ["context7", "exa"],
      sources: [],
    });
    expect(effective(policy, "claude", FLY).mcp).not.toContain("datadog");
  });
});

describe("matrix", () => {
  it("repo mode: agents as columns, cells carry on and deciding rules", () => {
    const m = matrix(policy, { repo: FLY });
    expect(m.columns).toEqual(["claude", "pi", "codex", "opencode"]);
    const row = m.rows.find((r) => r.item === "mcp:datadog")!;
    expect(row.cells.map((c) => c.on)).toEqual([false, true, false, false]);
    expect(row.cells[1]!.decidedBy.length).toBe(2);
  });

  it("agent mode: literal repos plus user as columns", () => {
    const m = matrix(policy, { agent: "claude" });
    expect(m.columns.slice(0, -1).sort()).toEqual([FLOW, BILLING, "github.com/acme/ledger", FLY].sort());
    expect(m.columns.at(-1)).toBe("user");
    const row = m.rows.find((r) => r.item === "mcp:atlas")!;
    expect(Object.fromEntries(m.columns.map((c, i) => [c, row.cells[i]!.on]))["user"]).toBe(false);
  });
});

describe("source: items resolve like a bundle", () => {
  const sha = "a".repeat(40);
  const make = (modes = "{ claude = \"flat\" }", extra = "") =>
    parsePolicy(
      `[targets]\neverywhere = { repos = "*" }\n\n[sources.s]\nrepo = "https://github.com/o/r"\npin = "${sha}"\nmodes = ${modes}\n\n[[rule]]\ngive = ["source:s"]\nto = "everywhere"\n${extra}`,
      [],
      { s: ["a", "b"] },
    );
  const flat = make();
  const repos = [null, "github.com/x/y"];
  const denied = make("{ claude = \"flat\" }", '\n[[rule]]\ndeny = ["source:s"]\nto = "everywhere"\n');

  it("expands to the token and its skills", () => {
    expect(flat.errors).toEqual([]);
    expect(expandItems(flat.policy, ["source:s", "skill:a"])).toEqual(["source:s", "skill:a", "skill:b"]);
    expect(sourcesOf(flat.policy, "a")).toEqual(["s"]);
  });

  it("shows its skills and token to a flat agent", () => {
    const e = effective(flat.policy, "codex", null);
    expect(e.skills).toEqual(expect.arrayContaining(["a", "b"]));
    expect(e.sources).toEqual(["s"]);
  });

  const cases = ["claude", "codex", "pi"].flatMap((a) => repos.map((r) => [a, r] as const));
  it.each(cases)("deny source:s hides everything for %s in %s", (agent, repo) => {
    expect(denied.errors).toEqual([]);
    const e = effective(denied.policy, agent, repo);
    expect(e.skills).not.toContain("a");
    expect(e.skills).not.toContain("b");
    expect(e.sources).toEqual([]);
    const x = explain(denied.policy, "source:s", agent, repo);
    expect(x.visible).toBe(false);
    expect(x.decidedBy.some((d) => d.verb === "deny")).toBe(true);
  });

  it("deny skill for one agent hides only that skill there", () => {
    const { policy: p, errors } = make("{ claude = \"flat\" }", '\n[[rule]]\ndeny = ["skill:a"]\nto = { agents = ["codex"] }\n');
    expect(errors).toEqual([]);
    expect(effective(p, "codex", null).skills).toEqual(expect.arrayContaining(["b"]));
    expect(effective(p, "codex", null).skills).not.toContain("a");
    expect(effective(p, "claude", null).skills).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("a native source drops its skills for that agent only", () => {
    const { policy: p, errors } = make('{ claude = "native" }');
    expect(errors).toEqual([]);
    const claude = effective(p, "claude", null);
    expect(claude.skills).not.toContain("a");
    expect(claude.skills).not.toContain("b");
    expect(claude.sources).toEqual(["s"]);
    expect(effective(p, "codex", null).skills).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("matrix has a source:s row", () => {
    expect(matrix(flat.policy, { repo: null }).rows.map((r) => r.item)).toContain("source:s");
  });
});
