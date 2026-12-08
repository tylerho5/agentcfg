import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective, entryText, expandItems, explain, matrix, repoChoice, sourcesOf, visible } from "../../src/policy/resolve.js";

const contract = readFileSync(new URL("../fixtures/enplace.toml", import.meta.url), "utf8");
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

const skill = (entry: string, extra = "") => {
  const r = parsePolicy(`${extra}[skills]\nx = ${entry}\n`, ["x"]);
  expect(r.errors).toEqual([]);
  return r.policy;
};

// Which of (agent, scope) the reach holds, over two agents and three scopes.
const grid = (entry: string, extra = "") => {
  const p = skill(entry, extra);
  return ["a", "b"].flatMap((a) => [null, "github.com/o/r1", "github.com/o/r2"].map((r) => (visible(p, "skill:x", a, r) ? 1 : 0)));
};

describe("membership: a cell is on when some rectangle holds its agent and scope", () => {
  it.each([
    ["omitted axes", "{}", [1, 1, 1, 1, 1, 1]],
    ['"all"', '{ agents = "all", repos = "all" }', [1, 1, 1, 1, 1, 1]],
    ["an agent list", '{ agents = ["a"] }', [1, 1, 1, 0, 0, 0]],
    ["an agent except", '{ agents = { except = ["a"] } }', [0, 0, 0, 1, 1, 1]],
    ["user scope only", '{ repos = ["user"] }', [1, 0, 0, 1, 0, 0]],
    ["every repo but not user", '{ repos = { except = ["user"] } }', [0, 1, 1, 0, 1, 1]],
    ["a repo list without user", '{ repos = ["github.com/o/r1"] }', [0, 1, 0, 0, 1, 0]],
    ["a glob minus an exception", '{ repos = { in = ["github.com/o/*"], except = ["github.com/o/r2"] } }', [0, 1, 0, 0, 1, 0]],
    ["a group", '{ repos = ["g"] }', [0, 0, 1, 0, 0, 1], '[groups]\ng = ["github.com/o/r2"]\n'],
    ["an empty agent list", "{ agents = [] }", [0, 0, 0, 0, 0, 0]],
    ["an on union", '{ on = [{ agents = ["a"], repos = ["user"] }, { agents = ["b"], repos = ["github.com/o/r2"] }] }', [1, 0, 0, 0, 0, 1]],
  ])("%s", (_n, entry, expected, extra = "") => {
    expect(grid(entry, extra)).toEqual(expected);
  });

  it("an unmanaged item is off, and an unmanaged plugin is observed", () => {
    const p = skill("{}");
    expect(explain(p, "skill:y", "a", null)).toEqual({ visible: false, entry: null });
    expect(explain(p, "plugin:z", "a", null)).toEqual({ visible: false, entry: null, observed: true });
  });

  it("a retired skill is never visible", () => {
    const p = parsePolicy('[skills]\nx = { lifecycle = "retired" }\n', ["x"]).policy;
    expect(explain(p, "skill:x", "a", null)).toMatchObject({ visible: false, retired: true, entry: { table: "skills", key: "x" } });
  });
});

describe("the contract example", () => {
  const cases: [string, string, string, [boolean, boolean, boolean]][] = [
    ["billing-worker", BILLING, "skill:pr", [true, true, true]],
    ["billing-worker", BILLING, "skill:webapp-testing", [true, true, true]],
    ["billing-worker", BILLING, "mcp:datadog", [false, false, false]],
    ["billing-worker", BILLING, "mcp:atlas", [true, true, true]],
    ["acme-flow", FLOW, "skill:webapp-testing", [false, false, false]],
    ["acme-flow", FLOW, "skill:theme-factory", [true, true, true]],
    ["side-project", FLY, "mcp:datadog", [false, true, false]],
    ["side-project", FLY, "skill:executing-plans", [false, false, false]],
  ];
  it.each(cases)("%s %s", (_n, repo, item, expected) => {
    expect(agents.map((a) => visible(policy, item, a, repo))).toEqual(expected);
  });
});

describe("explain", () => {
  it("points at the entry that decides the cell, on or off", () => {
    expect(explain(policy, "skill:webapp-testing", "claude", FLOW)).toEqual({ visible: false, entry: { table: "skills", key: "webapp-testing" } });
    expect(explain(policy, "mcp:datadog", "pi", FLY)).toEqual({ visible: true, entry: { table: "mcp", key: "datadog" } });
  });

  it.each([
    ["{}", "skills.x reaches every agent everywhere"],
    ['{ agents = { except = ["claude"] } }', "skills.x reaches every agent except claude everywhere"],
    ['{ agents = ["codex", "pi"], repos = ["user", "github.com/o/r"] }', "skills.x reaches codex and pi in user scope and github.com/o/r"],
    ['{ repos = { in = ["github.com/o/*"], except = ["github.com/o/legacy"] } }', "skills.x reaches every agent in github.com/o/* except github.com/o/legacy"],
    ['{ on = [{ agents = ["claude"] }, { agents = ["pi"], repos = ["user"] }] }', "skills.x reaches claude everywhere, and pi in user scope"],
    ["{ agents = [] }", "skills.x reaches no agent"],
  ])("reads %s as prose", (entry, text) => {
    expect(entryText(skill(entry), { table: "skills", key: "x" })).toBe(text);
  });
});

describe("effective", () => {
  it("lists sorted visible skills and mcp", () => {
    expect(effective(policy, "pi", FLY)).toEqual({
      skills: ["brand-guidelines", "code-review-checks", "grill-with-docs", "pr", "to-spec"],
      mcp: ["context7", "datadog", "exa"],
      hooks: [],
      sources: [],
      plugins: { on: [], off: [] },
    });
    expect(effective(policy, "claude", FLY).mcp).not.toContain("datadog");
  });

  it("puts a managed plugin off outside its reach and leaves an unmanaged one out", () => {
    const p = parsePolicy('[plugins]\nfoo = { agents = ["claude"] }\n', []).policy;
    expect(effective(p, "claude", null).plugins).toEqual({ on: ["foo"], off: [] });
    expect(effective(p, "codex", null).plugins).toEqual({ on: [], off: ["foo"] });
  });
});

describe("matrix", () => {
  it("repo mode: agents as columns, cells carry on and the deciding entry", () => {
    const m = matrix(policy, { repo: FLY });
    expect(m.columns).toEqual(["claude", "pi", "codex", "antigravity", "opencode"]);
    const row = m.rows.find((r) => r.item === "mcp:datadog")!;
    expect(row.cells.map((c) => c.on)).toEqual([false, true, false, false, false]);
    expect(row.cells[1]!.entry).toEqual({ table: "mcp", key: "datadog" });
  });

  it("agent mode: literal repos plus user as columns", () => {
    const m = matrix(policy, { agent: "claude" });
    expect(m.columns.slice(0, -1).sort()).toEqual([FLOW, BILLING, "github.com/acme/ledger", FLY].sort());
    expect(m.columns.at(-1)).toBe("user");
    const row = m.rows.find((r) => r.item === "mcp:atlas")!;
    expect(Object.fromEntries(m.columns.map((c, i) => [c, row.cells[i]!.on]))["user"]).toBe(false);
  });
});

describe("a source's skills inherit its reach, minus exclude", () => {
  const sha = "a".repeat(40);
  const make = (keys = "", extra = "") =>
    parsePolicy(
      `[sources.s]\nrepo = "https://github.com/o/r"\npin = "${sha}"\nmodes = { claude = "flat" }\n${keys}\n${extra}`,
      [],
      { s: ["a", "b"] },
    );
  const flat = make();

  it("expands to the token and its skills", () => {
    expect(flat.errors).toEqual([]);
    expect(expandItems(flat.policy, ["source:s", "skill:a"])).toEqual(["source:s", "skill:a", "skill:b"]);
    expect(sourcesOf(flat.policy, "a")).toEqual(["s"]);
  });

  it("shows its skills and token where it reaches", () => {
    const e = effective(flat.policy, "codex", null);
    expect(e.skills).toEqual(["a", "b"]);
    expect(e.sources).toEqual(["s"]);
    expect(explain(flat.policy, "skill:a", "codex", null)).toEqual({ visible: true, entry: { table: "sources", key: "s" } });
  });

  it("hides everything where it does not reach", () => {
    const { policy: p } = make("agents = []");
    expect(effective(p, "codex", null)).toMatchObject({ skills: [], sources: [] });
    expect(explain(p, "skill:a", "codex", null)).toEqual({ visible: false, entry: { table: "sources", key: "s" } });
  });

  it("exclude takes one skill out everywhere", () => {
    const { policy: p, errors } = make('exclude = ["a"]');
    expect(errors).toEqual([]);
    expect(effective(p, "codex", null).skills).toEqual(["b"]);
    expect(explain(p, "skill:a", "codex", null)).toMatchObject({ visible: false, excluded: true });
  });

  it("a skill's own entry adds to the source's reach", () => {
    const { policy: p } = make("agents = []", '[skills]\na = { agents = ["pi"] }\n');
    expect(visible(p, "skill:a", "pi", null)).toBe(true);
    expect(visible(p, "skill:a", "codex", null)).toBe(false);
  });

  it("a native source drops its skills for that agent only", () => {
    const { policy: p, errors } = parsePolicy(
      `[sources.s]\nrepo = "https://github.com/o/r"\npin = "${sha}"\nmodes = { claude = "native" }\n`, [], { s: ["a", "b"] },
    );
    expect(errors).toEqual([]);
    const claude = effective(p, "claude", null);
    expect(claude.skills).toEqual([]);
    expect(claude.sources).toEqual(["s"]);
    expect(effective(p, "codex", null).skills).toEqual(["a", "b"]);
  });

  it("matrix has a source:s row", () => {
    expect(matrix(flat.policy, { repo: null }).rows.map((r) => r.item)).toContain("source:s");
  });
});

describe("repoChoice", () => {
  const R = "github.com/o/r";
  const p = parsePolicy(
    `[skills]\npr = { agents = ["pi", "codex"], repo_copy = { agents = ["pi"], repos = ["${R}"] } }\n\n[mcp.gh]\nagents = ["codex"]\n`, ["pr", "grill-with-docs"],
  ).policy;
  it.each([
    ["skill:pr", "pi", R, true, "subscribe"],
    ["skill:pr", "codex", R, true, "override"],
    ["skill:pr", "claude", R, true, "disable"],
    ["skill:pr", "pi", "github.com/o/other", true, "override"],
    ["skill:pr", "pi", R, false, null],
    ["mcp:gh", "codex", R, true, "subscribe"],
    ["mcp:gh", "claude", R, true, "disable"],
    ["skill:grill-with-docs", "pi", R, true, null],
  ] as const)("%s for %s in %s (ships: %s) is %s", (item, agent, repo, ships, want) => {
    expect(repoChoice(p, item, agent, repo, ships)).toBe(want);
  });
});
