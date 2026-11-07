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
    ["external provides", '[external."plugin:p"]\nprovides = ["/abs/skill"]'],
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

  it("[external] entries load as read-only", () => {
    const { policy } = parse(contract);
    const ext = policy.external["plugin:org-skills"];
    expect(ext).toEqual({
      owner: "Acme org, managed settings",
      agents: ["claude"],
      scope: "everywhere",
      provides: ["skill:org-skills:query-db", "skill:org-skills:executing-plans"],
      control: "none",
    });
    expect(Object.isFrozen(ext)).toBe(true);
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
    ["provides as string", '[external.p]\nprovides = "skill:x"', "external.p", /provides must be an array of strings/],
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
});
