import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inlineCredential, parsePolicy } from "../../src/policy/parse.js";

const contract = readFileSync(new URL("../fixtures/agentcfg.toml", import.meta.url), "utf8");
const library = [
  "pr", "grill-with-docs", "code-review-checks", "to-spec", "brand-guidelines",
  "webapp-testing", "theme-factory", "bug-report",
  "frontend-design", "writing-skills", "datadog-search", "executing-plans",
];
const parse = (text: string, lib = library) => parsePolicy(text, lib);

describe("parsePolicy", () => {
  it("parses the spec contract example", () => {
    const { policy, errors } = parse(contract);
    expect(errors).toEqual([]);
    expect(policy.rules).toHaveLength(7);
    expect(policy.rules[0]).toMatchObject({ verb: "give", items: ["bundle:core"], to: "everywhere" });
    expect(policy.rules[6]).toMatchObject({ verb: "use_plugin", items: ["skill:executing-plans"], to: "side-project" });
    expect(policy.targets["agent-repos"]?.repos).toHaveLength(3);
    expect(policy.targets["pi-only"]).toEqual({ agents: ["pi"] });
    expect(policy.mcp["atlas"]).toMatchObject({ sensitive: true });
    expect(policy.mcp["datadog"]).toMatchObject({ env: ["DATADOG_TOKEN"], skills: ["datadog-search"] });
    expect(policy.skills["writing-skills"]).toEqual({ lifecycle: "retired", since: "2026-11-01" });
    expect(policy.bundles["core"]).toHaveLength(5);
    expect(policy.exports["side-project"]).toMatchObject({ pr: "mirror" });
    expect(policy.agents["claude"]).toMatchObject({ connectors: "off" });
  });

  it("keeps an explicit rule id and accepts an inline target", () => {
    const { policy, errors } = parse(`
[[rule]]
id = "r1"
deny = ["mcp:exa"]
to = { agents = ["claude"], repos = "github.com/friend/side-project" }
`);
    expect(errors).toEqual([]);
    expect(policy.rules[0]).toMatchObject({
      id: "r1", verb: "deny", to: { agents: ["claude"], repos: "github.com/friend/side-project" },
    });
  });

  it("unknown skill in a rule is an error naming the rule", () => {
    const { errors } = parse(`
[targets]
all = { repos = "*" }
[[rule]]
give = ["skill:pr"]
to = "all"
[[rule]]
id = "oops"
give = ["skill:nope"]
to = "all"
`);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.location).toBe("rule 2 (oops)");
    expect(errors[0]?.message).toContain("skill:nope");
  });

  it("checks only unqualified skills, and only defined bundles", () => {
    const { errors } = parse(`
[[rule]]
give = ["skill:org-skills:query-db", "mcp:undefined-server"]
to = { repos = "*" }
[[rule]]
give = ["bundle:missing"]
to = { repos = "*" }
`);
    expect(errors.map((e) => e.location)).toEqual(["rule 2"]);
    expect(errors[0]?.message).toContain("bundle:missing");
  });

  it("unknown target name and unknown bundle member are errors", () => {
    const { errors } = parse(`
[bundles]
b = ["ghost"]
[[rule]]
give = ["skill:pr"]
to = "nowhere"
`);
    expect(errors.map((e) => e.location).sort()).toEqual(["bundles.b", "rule 1"]);
  });

  it("sensitive server given to repos=\"*\" is an error", () => {
    const base = `
[mcp.atlas]
url = "https://m.example.com/mcp"
sensitive = true
[targets]
everywhere = { repos = "*" }
agentsonly = { agents = ["pi"] }
scoped = { repos = "github.com/o/*" }
`;
    const bad = (to: string) => parse(`${base}[[rule]]\ngive = ["mcp:atlas"]\nto = ${to}\n`).errors;
    for (const to of ['"everywhere"', '"agentsonly"', '{ repos = "*" }']) {
      const errors = bad(to);
      expect(errors, to).toHaveLength(1);
      expect(errors[0]?.location).toBe("rule 1");
      expect(errors[0]?.message).toContain("mcp:atlas");
    }
    expect(bad('"scoped"')).toEqual([]);
  });

  it.each([
    ["mcp command", '[mcp.a]\ncommand = "/Users/x/bin/node"'],
    ["mcp arg", '[mcp.a]\ncommand = "node"\nargs = ["C:/Users/x/i.js"]'],
    ["windows backslash", '[mcp.a]\ncommand = "C:\\\\Users\\\\x\\\\node.exe"'],
    ["tilde", '[mcp.a]\ncommand = "~/bin/node"'],
    ["target repo", '[targets]\nt = { repos = "/Users/x/code/r" }'],
    ["flag value", '[mcp.a]\ncommand = "srv"\nargs = ["--config=/opt/x/c.json"]'],
    ["key=value arg", '[mcp.a]\ncommand = "srv"\nargs = ["root=C:/Users/x"]'],
  ])("absolute path in any value is an error: %s", (_n, text) => {
    const { errors } = parse(text);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/absolute path/);
  });

  it("flags UNC and multi-segment slash paths", () => {
    for (const value of ["'\\\\host\\share\\node.exe'", '"/usr/bin/node"']) {
      const { errors } = parse(`[mcp.a]\ncommand = ${value}`);
      expect(errors, value).toHaveLength(1);
      expect(errors[0]?.message, value).toMatch(/^absolute path/);
    }
  });

  it("allows {home} placeholders, URLs and windows cmd flags", () => {
    const { errors } = parse('[mcp.a]\ncommand = "cmd"\nargs = ["/c", "npx"]\nurl = "https://x.example.com/mcp"\n[mcp.b]\ncommand = "{home}/bin/node"');
    expect(errors).toEqual([]);
  });

  it.each([
    ["table of values", '[mcp.a]\ncommand = "x"\nenv = { TOKEN = "abc123" }'],
    ["literal string", '[mcp.a]\ncommand = "x"\nenv = "sk-abc 123"'],
    ["key=value entry", '[mcp.a]\ncommand = "x"\nenv = ["TOKEN=abc123"]'],
  ])("literal value under env is an error (names only): %s", (_n, text) => {
    const { errors } = parse(text);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.location).toBe("mcp.a");
    expect(errors[0]?.message).toMatch(/env/);
  });

  it.each([
    [["--env", "API_KEY=x"], true],
    [["--env=API_KEY=x"], true],
    [["-e", "GITHUB_TOKEN=x"], true],
    [["API_KEY=x"], true],
    [["DB_PASSWORD=x"], true],
    [["CLIENT_SECRET=x"], true],
    [["auth-token=x"], true],
    [["TOKENIZERS_PARALLELISM=false"], false],
    [["KEYSTORE_PATH=/x"], false],
    [["AUTH_MODE=on"], false],
    [["AUTHOR=me"], false],
    [["-e", "API_KEY="], false],
  ])("assignment args %j are refused: %s", (args, refused) => {
    expect(inlineCredential({ args })).toBe(refused);
  });

  it("user [agents.opencode] extends generic", () => {
    const { policy, errors } = parse(contract);
    expect(errors).toEqual([]);
    expect(policy.agents["opencode"]).toMatchObject({
      extends: "generic",
      mcp: { file: "opencode.json", format: "opencode" },
    });
  });

  it("a user agent without extends is an error unless it is built in", () => {
    expect(parse("[agents.mine]\nconnectors = \"off\"").errors).toHaveLength(1);
    expect(parse("[agents.pi]\nconnectors = \"off\"").errors).toEqual([]);
  });

  it.each([
    ["sensitive as string", '[mcp.a]\nsensitive = "true"', "mcp.a", /sensitive must be a boolean/],
    ["args as string", '[mcp.a]\nargs = "node"', "mcp.a", /args must be an array of strings/],
    ["connectors as number", "[agents.claude]\nconnectors = 1", "agents.claude", /connectors must be a string/],
  ])("a wrong-typed field is reported: %s", (_n, text, location, message) => {
    const { errors } = parse(text);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.location).toBe(location);
    expect(errors[0]?.message).toMatch(message);
  });

  it("duplicate explicit rule ids are an error", () => {
    const { policy, errors } = parse(`
[[rule]]
id = "a"
give = ["skill:pr"]
to = { repos = "*" }
[[rule]]
id = "a"
deny = ["skill:pr"]
to = { agents = ["pi"] }
`);
    expect(errors.map((e) => e.location)).toEqual(["rule 2 (a)"]);
    expect(policy.rules).toHaveLength(1);
  });

  it("a rule that fails validation does not reserve its id", () => {
    const { policy, errors } = parse(`
[[rule]]
id = "a"
give = ["skill:nope"]
to = { repos = "*" }
[[rule]]
id = "a"
give = ["skill:pr"]
to = { repos = "*" }
[[rule]]
id = 5
give = ["skill:pr"]
to = { repos = "*" }
`);
    expect(errors.map((e) => e.location)).toEqual(["rule 1 (a)", "rule 3"]);
    expect(policy.rules.map((r) => r.id)).toEqual(["a"]);
  });

  it("invalid TOML yields one error and an empty policy", () => {
    const { policy, errors } = parse("[mcp.a\n");
    expect(errors).toHaveLength(1);
    expect(policy.rules).toEqual([]);
  });

  describe("sources", () => {
    const sha = (c: string) => c.repeat(40);
    const superpowers = {
      repo: "https://github.com/obra/superpowers",
      native: '{ claude = "superpowers@claude-plugins-official", pi = "git:github.com/obra/superpowers" }',
    };
    const block = (alias: string, o: Record<string, string> = {}) => {
      const f = { repo: '"https://github.com/o/r"', pin: `"${sha("a")}"`, ...o };
      return `[sources.${alias}]\n${Object.entries(f).map(([k, v]) => `${k} = ${v}`).join("\n")}\n`;
    };
    const design = `
[sources.superpowers]
repo = "${superpowers.repo}"
ref = "main"
pin = "${sha("0")}"
skills_path = "skills"
modes = { claude = "native", pi = "native", codex = "flat" }
native = ${superpowers.native}

[sources.caveman]
repo = "https://github.com/you/fork"
ref = "main"
pin = "${sha("1")}"
skills_path = "gen/skills"
modes = { claude = "flat", pi = "flat", codex = "flat" }

[sources.matt]
repo = "https://github.com/mattpocock/skills"
pin = "${sha("2")}"
skills_path = "skills"
pick = ["grilling"]
modes = { claude = "flat", pi = "flat", codex = "flat" }
`;
    const targets = '[targets]\neverywhere = { repos = "*" }\n';

    it("parses the design's three sources", () => {
      const { policy, errors } = parse(design);
      expect(errors).toEqual([]);
      expect(policy.sources["superpowers"]).toEqual({
        repo: superpowers.repo, ref: "main", follow: false, pin: sha("0"), skillsPath: "skills",
        modes: { claude: "native", pi: "native", codex: "flat" },
        native: { claude: "superpowers@claude-plugins-official", pi: "git:github.com/obra/superpowers" },
        adopt: false, skills: null,
      });
      expect(policy.sources["matt"]?.ref).toBe("main");
      expect(policy.sources["matt"]?.skills).toEqual(["grilling"]);
    });

    it("sourceSkills argument wins over pick", () => {
      const { policy } = parsePolicy(design, [], { matt: ["grilling"], superpowers: ["brainstorming", "tdd"] });
      expect(policy.sources["superpowers"]?.skills).toEqual(["brainstorming", "tdd"]);
    });

    it.each([
      ["alias", block("Super_Powers"), "sources.Super_Powers", "alias"],
      ["credential", block("a", { repo: '"https://tok@github.com/o/r"' }), "sources.a", "credential"],
      ["credential query", block("a", { repo: '"https://github.com/o/r?access_token=x"' }), "sources.a", "credential"],
      ["credential fragment", block("a", { repo: '"https://github.com/o/r#frag"' }), "sources.a", "credential"],
      ["full commit sha", block("a", { pin: '"main"' }), "sources.a", "full commit sha"],
      ["skills_path", block("a", { skills_path: '"../x"' }), "sources.a", "skills_path"],
      ["flat or native", block("a", { modes: '{ claude = "both" }' }), "sources.a", "flat or native"],
      ["native", block("a", { modes: '{ generic = "native" }' }), "sources.a", "native"],
      [
        "unknown source",
        `${targets}[[rule]]\ngive = ["source:nope"]\nto = "everywhere"\n`,
        "rule 1", "unknown source",
      ],
      [
        "flat mode",
        `${block("superpowers", { modes: '{ claude = "native" }', pick: '["brainstorming"]' })}${targets}[[rule]]\ndeny = ["skill:brainstorming"]\nto = "everywhere"\n`,
        "rule 1", "flat mode",
      ],
    ])("refuses: %s", (_n, text, location, fragment) => {
      const { errors } = parse(text);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.location.startsWith(location)).toBe(true);
      expect(errors[0]?.message).toContain(fragment);
      expect(errors[0]?.message).not.toMatch(/\btok\b/);
    });

    it("a username-only ssh url is not a credential", () => {
      const { errors } = parse(block("a", { repo: '"ssh://git@github.com/o/r.git"' }));
      expect(errors).toEqual([]);
    });

    it.each([
      ["the registry", undefined, 0],
      ["claude has a plugin toggle", new Set(["claude"]), 0],
      ["claude has none", new Set<string>(), 1],
    ])("a repo-scoped rule on a native source, %s", (_n, toggles, count) => {
      const text = `${block("superpowers", { modes: '{ claude = "native" }' })}[[rule]]\ndeny = ["source:superpowers"]\nto = { agents = ["claude"], repos = "github.com/a/b" }\n`;
      const { errors } = parsePolicy(text, library, {}, {}, toggles);
      expect(errors).toHaveLength(count);
      if (count) expect(errors[0]?.message).toContain("flat mode");
    });

    it("accepts plugin items, unqualified and qualified", () => {
      const text = '[[rule]]\ndeny = ["plugin:corp-skills", "plugin:foo@m1"]\nto = { agents = ["codex"], repos = "github.com/a/b" }\n';
      const { policy, errors } = parse(text);
      expect(errors).toEqual([]);
      expect(policy.rules[0]?.items).toEqual(["plugin:corp-skills", "plugin:foo@m1"]);
    });

    it("deny of one native-source skill for a flat agent parses", () => {
      const text = `${block("superpowers", { modes: '{ claude = "native" }', pick: '["brainstorming"]' })}[[rule]]\ndeny = ["skill:brainstorming"]\nto = { agents = ["codex"] }\n`;
      expect(parse(text).errors).toEqual([]);
    });

    it("unknown skill is accepted while a source tree is unknown", () => {
      const rule = '[[rule]]\ngive = ["skill:ghost"]\nto = { repos = "*" }\n';
      expect(parse(`${block("a")}${rule}`).errors).toEqual([]);
      const known = parsePolicy(`${block("a")}${rule}`, [], { a: ["real"] });
      expect(known.errors).toHaveLength(1);
      expect(known.errors[0]?.message).toContain("unknown skill");
    });
  });
});
