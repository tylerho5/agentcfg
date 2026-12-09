import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";

const parse = (text: string) => parsePolicy(text, ["pr"]);
const SHA = "a".repeat(40);
const SOURCE = `repo = "https://example.com/s"\npin = "${SHA}"`;

describe("unknown keys", () => {
  it.each([
    ["the top level", `agent = ["pi"]\n`, "agent", /^unknown key agent in the top level; allowed keys: groups, skills/],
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

  it("accepts the legacy [external] table, and leaves [[rule]] to its own error", () => {
    expect(parse(`[external."plugin:x"]\nagents = ["pi"]\n`).errors).toEqual([]);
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
