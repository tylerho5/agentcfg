import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { git } from "./helpers/git.js";
import { BASE_POLICY, installClaudePlugin, setupCli, writeRemote, type Fixture } from "./helpers/cli-fixture.js";

const PLUGIN = `
[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:gh-stack", "skill:org-skills:rpr"]
control  = "none"
`;

let fx: Fixture;

const cmd = (...argv: string[]) => run(argv, fx.deps);
const json = (text: string) => JSON.parse(text) as {
  status: string; effect: { item: string; agent: string; layer: string; before: string; after: string }[];
  unchanged: { reason_code: string; reason: string }[]; needs_you: { reason_code: string; action: string }[];
};

function start(policy = BASE_POLICY, files: Record<string, string> = {}) {
  fx = setupCli(policy, files);
}

afterEach(() => fx?.restore());

describe("A1: a change that resolves nothing is refused or reported as no change", () => {
  beforeEach(() => start(`${BASE_POLICY}\n[[rule]]\ndeny = ["mcp:discord"]\nto   = "billing"\n`));

  it("names the deny rule and writes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "mcp:discord", "--agent", "codex", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.status).toBe("refused");
    expect(out.needs_you[0]!.reason_code).toBe("rule_denied");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:discord", agent: "codex", layer: "policy", before: "denied", after: "denied" }));
    expect(out.unchanged[0]!.reason).toMatch(/agentcfg\.toml:\d+ denies mcp:discord for this target/);
    expect(fx.policy()).not.toContain('give = ["mcp:discord"]\nto   = {');
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: an only rule that excludes the target", () => {
  beforeEach(() => start(BASE_POLICY));

  it("names the only rule and writes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "mcp:discord", "--agent", "codex", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("rule_denied");
    expect(out.unchanged[0]!.reason).toMatch(/only mcp:discord/);
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: a retired skill", () => {
  beforeEach(() => start(`${BASE_POLICY}\n[skills]\nrpr = { lifecycle = "retired", since = "2026-11-01" }\n`));

  it("is refused without writing a dead rule", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "skill:rpr", "--agent", "claude", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("item_retired");
    expect(out.unchanged[0]!.reason).toContain("retires skill:rpr");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: a grant an existing rule already covers", () => {
  beforeEach(() => start(BASE_POLICY));

  it("is no change, not a redundant write", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "skill:pr", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.status).toBe("no_change");
    expect(out.unchanged[0]!.reason_code).toBe("already_matches");
    expect(out.unchanged[0]!.reason).toContain("already keeps skill:pr on");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: commands whose edit changes no selection still write", () => {
  beforeEach(() => start(BASE_POLICY));

  it("adds a target no rule uses yet", async () => {
    const r = await cmd("target", "add", "chartmetric", "--repos", "github.com/acme/billing-worker");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain("chartmetric = { repos =");
  });

  it("retires a skill that is not given anywhere", async () => {
    await cmd("revoke", "skill:rpr", "--to", "billing", "--yes");
    const r = await cmd("retire", "rpr", "--yes");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toMatch(/rpr = \{ lifecycle = "retired"/);
  });
});

describe("A2: use-plugin names the plugin copy", () => {
  beforeEach(() => {
    start(BASE_POLICY, { "devices/mbp.toml": PLUGIN });
    installClaudePlugin(fx.home, "org-skills@acme", ["gh-stack", "rpr"]);
  });

  it("normalizes a qualified id and writes the bare skill", async () => {
    const r = await cmd("use-plugin", "skill:org-skills:rpr", "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain('use_plugin = ["skill:rpr"]');
    expect(fx.remotePolicy()).not.toContain('use_plugin = ["skill:org-skills:rpr"]');
    const out = json(r.stdout);
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "skill:rpr", agent: "claude", layer: "config", before: "personal", after: "plugin:org-skills", state: "applied" }));
    const settings = JSON.parse(readFileSync(join(fx.billing, ".claude/settings.local.json"), "utf8")) as { skillOverrides?: Record<string, string> };
    expect(settings.skillOverrides).toEqual({ rpr: "off" });
  });

  it("refuses a skill no plugin provides", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("use-plugin", "skill:humanizer", "--agent", "claude", "--repo", "billing-worker", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("plugin_missing");
    expect(out.unchanged[0]!.reason).toContain("No [external] plugin entry provides skill:humanizer");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });

  it("takes the spec form with the bare skill name", async () => {
    const r = await cmd("use-plugin", "skill:rpr", "--agent", "claude", "--repo", "billing-worker", "--yes");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain('use_plugin = ["skill:rpr"]');
    expect(r.stdout).toContain("plugin:org-skills");
  });
});

describe("plugin items", () => {
  const entry = (agent: string, id: string, name: string, marketplace?: string) =>
    `[[plugins]]\nagent = "${agent}"\nid = "${id}"\nname = "${name}"\n${marketplace ? `marketplace = "${marketplace}"\n` : ""}scope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;
  const claude = (id: string) => entry("claude", id, id.split("@")[0]!, id.split("@")[1]);
  const inventory = {
    "devices/mbp.toml": claude("foo@m1") + claude("foo@m2") + claude("superpowers@agentcfg-superpowers") + entry("pi", "../pkg", "@scope/pkg"),
    "devices/other.toml": claude("bar@m1"),
  };

  it.each([
    ["plugin:foo", "ambiguous_plugin", "plugin:foo@m1 and plugin:foo@m2"],
    ["plugin:foo@m1", null, ""],
    ["plugin:bar@m1", "unknown_item", "Use plugin:bar"],
    ["plugin:bar", null, ""],
    ["plugin:@scope/pkg", null, ""],
    ["plugin:superpowers", "unknown_item", "source:superpowers"],
  ])("deny %s", async (item, refusal, text) => {
    start(BASE_POLICY, inventory);
    const r = await cmd("deny", item, "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    const out = json(r.stdout);
    if (refusal) {
      expect(out.status).toBe("refused");
      expect(out.needs_you[0]!.reason_code).toBe(refusal);
      expect(`${out.unchanged[0]!.reason} ${out.needs_you[0]!.action}`).toContain(text);
      return;
    }
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain(`deny = ["${item}"]`);
    expect(out.effect).toContainEqual(expect.objectContaining({ item, agent: "claude", layer: "policy", before: "observed", after: "denied" }));
  });

  it("a repo deny is written to the repo's checkout and reported as applied", async () => {
    start(BASE_POLICY, { "devices/mbp.toml": claude("bar@m1") });
    installClaudePlugin(fx.home, "bar@m1", []);
    const r = await cmd("deny", "plugin:bar", "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(0);
    expect(json(r.stdout).effect).toContainEqual(expect.objectContaining({
      item: "plugin:bar", agent: "claude", layer: "config", scope: "repo:github.com/acme/billing-worker", before: "observed", after: "disabled", state: "applied",
    }));
    expect(JSON.parse(readFileSync(join(fx.billing, ".claude/settings.local.json"), "utf8"))).toEqual({ enabledPlugins: { "bar@m1": false } });
  });

  it.each([
    [["--agent", "cursor"], "refused"],
    [[], "applied"],
  ])("with an agent that has no plugin switch, deny %j is %s", async (agent, status) => {
    start(`${BASE_POLICY}\n[agents.cursor]\nextends = "generic"\n`, { "devices/mbp.toml": claude("bar@m1") });
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("deny", "plugin:bar", ...agent, "--repo", "billing-worker", "--yes", "--json");
    const out = json(r.stdout);
    expect(out.status).toBe(status);
    if (status === "applied") return expect(out.needs_you.filter((n) => n.reason_code === "cannot_enforce")).toEqual([]);
    expect(out.needs_you[0]!.reason_code).toBe("cannot_enforce");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});
