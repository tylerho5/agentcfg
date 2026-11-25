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
  it("parses the spec contract example into one reach per entry", () => {
    const { policy, errors } = parse(contract);
    expect(errors).toEqual([]);
    expect(policy.groups["agent-repos"]).toHaveLength(3);
    expect(policy.reach["skill:pr"]).toEqual({ on: false, rects: [{ agents: { kind: "all", written: "omitted" }, repos: { kind: "all", written: "omitted" } }] });
    expect(policy.reach["skill:theme-factory"]?.rects[0]?.repos).toEqual({ kind: "list", items: ["agent-repos"] });
    expect(policy.reach["mcp:datadog"]?.rects[0]).toEqual({ agents: { kind: "list", items: ["pi"] }, repos: { kind: "list", items: ["github.com/friend/side-project"] } });
    expect(policy.mcp["atlas"]).toMatchObject({ sensitive: true });
    expect(policy.mcp["datadog"]).toEqual({
      command: "{home}/.local/bin/node", args: ["{home}/code/datadog-mcp/index.js"], env: ["DATADOG_TOKEN"], skills: ["datadog-search"],
    });
    expect(policy.skills["writing-skills"]).toEqual({ lifecycle: "retired", since: "2026-11-01" });
    expect(policy.skills["frontend-design"]).toEqual({ invocation: "manual" });
    expect(policy.exports["side-project"]).toMatchObject({ pr: "mirror" });
    expect(policy.agents["claude"]).toMatchObject({ connectors: "off" });
  });

  it.each([
    ["omitted", "{}", { kind: "all", written: "omitted" }],
    ["all", '{ agents = "all" }', { kind: "all", written: "all" }],
    ["a list", '{ agents = ["codex", "pi"] }', { kind: "list", items: ["codex", "pi"] }],
    ["except", '{ agents = { except = ["claude"] } }', { kind: "except", in: null, except: ["claude"] }],
    ["in and except", '{ agents = { in = ["codex", "pi"], except = ["pi"] } }', { kind: "except", in: ["codex", "pi"], except: ["pi"] }],
  ])("an axis written as %s parses to its form", (_n, entry, axis) => {
    const { policy, errors } = parse(`[skills]\npr = ${entry}\n`);
    expect(errors).toEqual([]);
    expect(policy.reach["skill:pr"]?.rects[0]?.agents).toEqual(axis);
  });

  it("on lists rectangles as a union", () => {
    const { policy, errors } = parse(`[groups]
apps = ["github.com/acme/web"]
[skills]
pr = { on = [
  { agents = ["claude"], repos = ["github.com/acme/*"] },
  { agents = ["codex", "pi"], repos = ["apps", "user"] },
] }
`);
    expect(errors).toEqual([]);
    expect(policy.reach["skill:pr"]).toEqual({
      on: true,
      rects: [
        { agents: { kind: "list", items: ["claude"] }, repos: { kind: "list", items: ["github.com/acme/*"] } },
        { agents: { kind: "list", items: ["codex", "pi"] }, repos: { kind: "list", items: ["apps", "user"] } },
      ],
    });
  });

  it("an item with no entry has no reach", () => {
    expect(parse("[skills]\npr = {}\n").policy.reach["skill:to-spec"]).toBeUndefined();
  });

  it.each([
    ["[[rule]]", '[[rule]]\ngive = ["skill:pr"]\nto = { repos = "*" }\n', "[[rule]]", "not part of the policy"],
    ["[targets]", '[targets]\neverywhere = { repos = "*" }\n', "[targets]", "not part of the policy"],
    ["[bundles]", '[bundles]\ncore = ["pr"]\n', "[bundles]", "not part of the policy"],
    ["reach on a retired skill", '[skills]\npr = { lifecycle = "retired", agents = ["pi"] }\n', "skills.pr", "retired skill takes no agents"],
    ["a plugin named both ways", '[plugins]\nfoo = {}\n"foo@m1" = { agents = ["claude"] }\n', "plugins.foo@m1", "both plain and with its marketplace"],
    ["a sensitive server on all", '[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\n', "mcp.atlas", "sensitive server"],
    ["a sensitive server on except", '[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nrepos = { except = ["github.com/o/x"] }\n', "mcp.atlas", "sensitive server"],
    ["a sensitive server on a star", '[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nrepos = ["*"]\n', "mcp.atlas", "sensitive server"],
    ["a sensitive server on a group holding a star", '[groups]\nall = ["*"]\n\n[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nrepos = ["all"]\n', "mcp.atlas", "sensitive server"],
    ["a sensitive server in a group holding a star", '[groups]\nall = ["*"]\n\n[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nrepos = { in = ["all"], except = ["github.com/o/x"] }\n', "mcp.atlas", "sensitive server"],
    ["a bare repo name", '[skills]\npr = { repos = ["api"] }\n', "skills.pr", '"api", which is neither'],
    ["a bare name in on", '[skills]\npr = { on = [{ repos = ["api"] }] }\n', "skills.pr.on[0]", '"api", which is neither'],
    ["a bare name in a group", '[groups]\napps = ["api"]\n', "groups.apps", "not a repo pattern"],
    ["a leading star in repos", '[skills]\npr = { repos = ["*/api"] }\n', "skills.pr", "only a trailing * is supported"],
    ["a middle star in on", '[skills]\npr = { on = [{ repos = ["github.com/*/api"] }] }\n', "skills.pr.on[0]", '"github.com/*/api"'],
    ["a star at both ends in except", '[skills]\npr = { repos = { except = ["github.com/initech/*a*"] } }\n', "skills.pr", '"github.com/initech/*a*"'],
    ["two trailing stars in a group", '[groups]\napps = ["github.com/initech/**"]\n', "groups.apps", "only a trailing * is supported"],
    ["on beside agents", '[skills]\npr = { agents = ["pi"], on = [{}] }\n', "skills.pr", "not both"],
    ["a bad axis", '[skills]\npr = { agents = { only = ["pi"] } }\n', "skills.pr", "agents must be"],
    ["an unknown skill", "[skills]\nnope = {}\n", "skills.nope", "unknown skill nope"],
  ])("rejects %s and names its key", (_n, text, location, fragment) => {
    const { errors } = parse(text);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.location).toBe(location);
    expect(errors[0]?.message).toContain(fragment);
  });

  it("accepts the bare star and trailing-star globs in repos and groups", () => {
    const text = '[groups]\ninitech = ["github.com/initech/*"]\n\n[skills]\npr = { repos = ["*"] }\nto-spec = { repos = { in = ["initech"], except = ["github.com/initech/legacy-*"] } }\n';
    expect(parse(text).errors).toEqual([]);
  });

  it("a sensitive server may reach a glob minus exceptions", () => {
    const text = '[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nrepos = { in = ["github.com/o/*"], except = ["github.com/o/x"] }\n';
    expect(parse(text).errors).toEqual([]);
  });

  it("a sensitive server that reaches no agent needs no repo list", () => {
    expect(parse('[mcp.atlas]\nurl = "https://m.example.com/mcp"\nsensitive = true\nagents = []\n').errors).toEqual([]);
  });


  it.each([
    ["mcp command", '[mcp.a]\ncommand = "/Users/x/bin/node"'],
    ["mcp arg", '[mcp.a]\ncommand = "node"\nargs = ["C:/Users/x/i.js"]'],
    ["windows backslash", '[mcp.a]\ncommand = "C:\\\\Users\\\\x\\\\node.exe"'],
    ["tilde", '[mcp.a]\ncommand = "~/bin/node"'],
    ["group repo", '[groups]\nt = ["/Users/x/code/r"]'],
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

  it("invalid TOML yields one error and an empty policy", () => {
    const { policy, errors } = parse("[mcp.a\n");
    expect(errors).toHaveLength(1);
    expect(policy.reach).toEqual({});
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

    it("parses the design's three sources", () => {
      const { policy, errors } = parse(design);
      expect(errors).toEqual([]);
      expect(policy.sources["superpowers"]).toEqual({
        repo: superpowers.repo, ref: "main", follow: false, pin: sha("0"), skillsPath: "skills",
        modes: { claude: "native", pi: "native", codex: "flat" },
        native: { claude: "superpowers@claude-plugins-official", pi: "git:github.com/obra/superpowers" },
        adopt: false, exclude: [], skills: null,
      });
      expect(policy.sources["matt"]?.ref).toBe("main");
      expect(policy.sources["matt"]?.skills).toEqual(["grilling"]);
    });

    it("sourceSkills argument wins over pick", () => {
      const { policy } = parsePolicy(design, [], { matt: ["grilling"], superpowers: ["brainstorming", "tdd"] });
      expect(policy.sources["superpowers"]?.skills).toEqual(["brainstorming", "tdd"]);
    });

    it("a source entry carries its reach and an exclude list", () => {
      const { policy, errors } = parsePolicy(block("a", { exclude: '["x"]', agents: '["codex"]' }), [], { a: ["x", "y"] });
      expect(errors).toEqual([]);
      expect(policy.sources["a"]?.exclude).toEqual(["x"]);
      expect(policy.reach["source:a"]?.rects[0]?.agents).toEqual({ kind: "list", items: ["codex"] });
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
      ["exclude on a native source", block("a", { modes: '{ claude = "native" }', pick: '["x"]', exclude: '["x"]' }), "sources.a", "flat mode"],
      ["exclude of a skill it lacks", block("a", { pick: '["x"]', exclude: '["y"]' }), "sources.a", "does not provide"],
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
    ])("a repo-scoped reach on a native source, %s", (_n, toggles, count) => {
      const text = block("superpowers", { modes: '{ claude = "native" }', agents: '["claude"]', repos: '["github.com/a/b"]' });
      const { errors } = parsePolicy(text, library, {}, toggles);
      expect(errors).toHaveLength(count);
      if (count) expect(errors[0]?.message).toContain("flat mode");
    });

    it("a native source off everywhere needs no plugin toggle", () => {
      const text = block("superpowers", { modes: '{ claude = "native" }', agents: "[]" });
      expect(parsePolicy(text, library, {}, new Set()).errors).toEqual([]);
    });

    it("accepts plugin entries, plain and qualified", () => {
      const { policy, errors } = parse('[plugins]\ncorp-skills = { agents = ["codex"] }\n"foo@m1" = {}\n');
      expect(errors).toEqual([]);
      expect(Object.keys(policy.reach).sort()).toEqual(["plugin:corp-skills", "plugin:foo@m1"]);
    });

    it("a skill entry is accepted while a source tree is unknown", () => {
      const skill = "[skills]\nghost = {}\n";
      expect(parse(`${block("a")}${skill}`).errors).toEqual([]);
      const known = parsePolicy(`${block("a")}${skill}`, [], { a: ["real"] });
      expect(known.errors).toHaveLength(1);
      expect(known.errors[0]?.message).toContain("unknown skill");
    });
  });
});

describe("repo_copy", () => {
  it("parses on a library skill and on a server with a definition", () => {
    const { policy, errors } = parse(`[skills]\npr = { repo_copy = { agents = ["pi"], repos = ["github.com/o/r"] } }\n\n[mcp.x]\ncommand = "c"\nrepo_copy = { agents = ["pi"] }\n`);
    expect(errors).toEqual([]);
    expect(policy.repoCopy?.["skill:pr"]?.rects[0]?.repos).toEqual({ kind: "list", items: ["github.com/o/r"] });
    expect(policy.repoCopy?.["mcp:x"]?.rects[0]?.agents).toEqual({ kind: "list", items: ["pi"] });
  });

  it.each([
    ["a plugin", `[plugins]\nfoo = { repo_copy = {} }\n`, []],
    ["a source", `[sources.s]\nrepo = "https://example.com/s"\nrepo_copy = {}\n`, []],
    ["a retired skill", `[skills]\npr = { lifecycle = "retired", since = "2026-11-01", repo_copy = {} }\n`, []],
    ["a skill only repos ship", `[skills]\nteam = { repo_copy = {} }\n`, ["team"]],
    ["a server only repos define", `[mcp.gh]\nagents = ["codex"]\nrepo_copy = {}\n`, []],
  ])("is rejected on %s", (_label, text, shipped) => {
    const { errors } = parsePolicy(text, library, {}, undefined, shipped);
    expect(errors.some((e) => e.message.includes("repo_copy"))).toBe(true);
  });

  it("accepts an entry for a skill a device records as committed to a repo", () => {
    const { policy, errors } = parsePolicy(`[skills]\nteam = { agents = { except = ["codex"] } }\n`, library, {}, undefined, ["team"]);
    expect(errors).toEqual([]);
    expect(policy.repoOnly).toEqual(["skill:team"]);
  });
});
