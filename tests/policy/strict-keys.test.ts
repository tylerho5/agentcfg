import { describe, expect, it } from "vitest";
import { NAME } from "../../src/name.js";
import { fmtPolicy, setGroup, setReach } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { packageVersion } from "../../src/version.js";

const parse = (text: string) => parsePolicy(text, ["pr"]);
const SHA = "a".repeat(40);
const SOURCE = `repo = "https://example.com/s"\npin = "${SHA}"`;

describe("unknown keys", () => {
  it.each([
    ["the top level", `agent = ["pi"]\n`, "agent", /^unknown key agent in the top level; allowed keys: min_version, groups, skills/],
    ["a skill entry", `[skills]\npr = { agnts = ["pi"] }\n`, "skills.pr.agnts", /^unknown key agnts in skills\.pr; allowed keys: invocation, lifecycle, since, agents, repos, on, repo_copy/],
    ["an mcp server", `[mcp.x]\ncommand = "c"\nargz = []\n`, "mcp.x.argz", /^unknown key argz in mcp\.x; allowed keys: command, args, url/],
    ["a plugin entry", `[plugins]\nfoo = { agent = ["pi"] }\n`, "plugins.foo.agent", /^unknown key agent in plugins\.foo; allowed keys: agents, repos, on, repo_copy/],
    ["a source", `[sources.s]\n${SOURCE}\nrefs = "main"\n`, "sources.s.refs", /^unknown key refs in sources\.s; allowed keys: repo, ref, follow/],
    ["a repo_copy table", `[skills]\npr = { repo_copy = { agent = ["pi"] } }\n`, "skills.pr.repo_copy.agent", /^unknown key agent in skills\.pr\.repo_copy; allowed keys: agents, repos, on/],
    ["an on rectangle", `[skills]\npr = { on = [{ agent = ["pi"] }] }\n`, "skills.pr.on[0].agent", /^unknown key agent in skills\.pr\.on\[0\]; allowed keys: agents, repos/],
    ["an oauth table", `[mcp.x]\nurl = "https://x.test/mcp"\noauth = { client = "a" }\n`, "mcp.x.oauth.client", /^unknown key client in mcp\.x\.oauth; allowed keys: client_id, callback_port/],
    ["the dashboard table", `[dashboard]\nhub = "d"\nurl = "http://d:1"\ntoken = "x"\n`, "dashboard.token", /^unknown key token in dashboard; allowed keys: hub, url$/],
    ["an agent table", `[agents.codex]\nconnector = "off"\n`, "agents.codex.connector", /^unknown key connector in agents\.codex; allowed keys: extends, connectors, mcp, instructions/],
    ["an agent mcp table", `[agents.codex.mcp]\nignores = ["a"]\n`, "agents.codex.mcp.ignores", /^unknown key ignores in agents\.codex\.mcp; allowed keys: file, format, ignore/],
  ])("%s rejects it at the key's location", (_table, text, location, message) => {
    const { errors } = parse(text);
    expect(errors.map((e) => [e.location, e.message])).toEqual([[location, expect.stringMatching(message)]]);
  });

  it("accepts the legacy [external] table and a [hook] table, and leaves [[rule]] to its own error", () => {
    expect(parse(`[external."plugin:x"]\nagents = ["pi"]\n`).errors).toEqual([]);
    expect(parse(`[hook.demo]\nevent = "after_tool"\ncommand = "node"\n`).errors).toEqual([]);
    const { errors } = parse(`[[rule]]\nitem = "x"\n`);
    expect(errors.map((e) => e.message)).toEqual([expect.stringContaining("not part of the policy")]);
  });

  it.each([
    ["a key one edit from an allowed key", `[skills]\npr = { agent = ["pi"] }\n`, "; did you mean agents?"],
    ["a transposed key", `[skills]\npr = { repso = ["x/y/z"] }\n`, "; did you mean repos?"],
  ])("suggests the allowed key for %s", (_n, text, hint) => {
    expect(parse(text).errors[0]?.message.endsWith(hint)).toBe(true);
  });

  it("gives no suggestion when no allowed key is close", () => {
    const { errors } = parse(`[skills]\npr = { colour = "red" }\n`);
    expect(errors[0]?.message).not.toContain("did you mean");
  });

  it("reports every unknown key in a table", () => {
    expect(parse(`[skills]\npr = { agent = [], repo = [] }\n`).errors.map((e) => e.location)).toEqual(["skills.pr.agent", "skills.pr.repo"]);
  });
});

describe("min_version", () => {
  const needed = (v: string) => `min_version = "${v}"\n`;

  it("is met by a lower or equal requirement", () => {
    expect(parse(needed("0.0.1")).errors).toEqual([]);
    expect(parse(needed(packageVersion())).errors).toEqual([]);
  });

  it("refuses a policy that needs a newer version, naming both versions", () => {
    const { errors } = parse(needed("999.0.0"));
    expect(errors.map((e) => [e.location, e.message])).toEqual([
      ["min_version", `the policy needs ${NAME} 999.0.0 or later, this device runs ${packageVersion()}; update ${NAME} on this device`],
    ]);
  });

  it("compares each part as a number", () => {
    const [major, minor, patch] = packageVersion().split(".").map(Number) as [number, number, number];
    expect(parse(needed(`${major}.${minor}.${patch + 1}`)).errors).toHaveLength(1);
    expect(parse(needed(`${major}.${minor + 1}.0`)).errors).toHaveLength(1);
    expect(parse(needed(`${major + 1}.0.0`)).errors).toHaveLength(1);
    expect(parse(needed(`${major}.${minor}.${patch}`)).errors).toHaveLength(0);
  });

  it.each([
    ["not a string", `min_version = 1\n`],
    ["two parts", needed("1.2")],
    ["a range", needed(">=1.2.3")],
    ["empty", needed("")],
  ])("refuses a value that is %s", (_n, text) => {
    expect(parse(text).errors.map((e) => [e.location, e.message])).toEqual([["min_version", expect.stringContaining("min_version must be a version string")]]);
  });

  it("reports only the version error when the requirement is unmet, whatever else the file holds", () => {
    const text = `min_version = "999.0.0"\nnew_top_key = 1\n[skills]\npr = { shiny = true }\n[future]\nx = 1\n`;
    expect(parse(text).errors.map((e) => e.location)).toEqual(["min_version"]);
  });

  it("does not exempt the rest of the file once the requirement is met", () => {
    expect(parse(`${needed("0.0.1")}agent = []\n`).errors.map((e) => e.location)).toEqual(["agent"]);
  });

  it("survives fmt and policy edits", () => {
    const text = `# my policy\nmin_version = "0.1.0"\n\n[skills]\nzed = {}\npr = {}\n\n[groups]\na = ["github.com/o/r"]\n`;
    expect(fmtPolicy(text).startsWith(`# my policy\nmin_version = "0.1.0"\n\n[groups]`)).toBe(true);
    const pi = { on: false, rects: [{ agents: { kind: "list" as const, items: ["pi"] }, repos: { kind: "all" as const, written: "omitted" as const } }] };
    expect(setReach(text, "skill:pr", pi)).toContain(`min_version = "0.1.0"`);
    expect(setGroup(text, "b", ["github.com/o/s"])).toContain(`min_version = "0.1.0"`);
  });
});
