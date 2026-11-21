import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { loadWorkspace, type Workspace } from "../src/commands/common.js";
import { git } from "./helpers/git.js";
import { BASE_POLICY, installClaudePlugin, setupCli, writeRemote, type Fixture } from "./helpers/cli-fixture.js";

const PLUGIN = `
[external."plugin:org-skills"]
owner    = "Acme org, managed settings"
agents   = ["claude"]
scope    = "everywhere"
provides = ["skill:org-skills:executing-plans", "skill:org-skills:to-spec"]
control  = "none"
`;

let fx: Fixture;

const cmd = (...argv: string[]) => run(argv, fx.deps);
const json = (text: string) => JSON.parse(text) as {
  status: string; commit: string; changed: { operation: string; summary: string }[]; effect: { item: string; agent: string; scope: string; layer: string; before: string; after: string }[];
  unchanged: { reason_code: string; reason: string }[]; needs_you: { reason_code: string; action: string }[];
};

function start(policy = BASE_POLICY, files: Record<string, string> = {}) {
  fx = setupCli(policy, files);
}

afterEach(() => fx?.restore());

describe("A1: a change that resolves nothing is refused or reported as no change", () => {
  beforeEach(() => start(`${BASE_POLICY}\n[[rule]]\ndeny = ["mcp:datadog"]\nto   = "billing"\n`));

  it("names the deny rule and writes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "mcp:datadog", "--agent", "codex", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.status).toBe("refused");
    expect(out.needs_you[0]!.reason_code).toBe("rule_denied");
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:datadog", agent: "codex", layer: "policy", before: "denied", after: "denied" }));
    expect(out.unchanged[0]!.reason).toMatch(/agentcfg\.toml:\d+ denies mcp:datadog for this target/);
    expect(fx.policy()).not.toContain('give = ["mcp:datadog"]\nto   = {');
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: an only rule that excludes the target", () => {
  beforeEach(() => start(BASE_POLICY));

  it("names the only rule and writes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "mcp:datadog", "--agent", "codex", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("rule_denied");
    expect(out.unchanged[0]!.reason).toMatch(/only mcp:datadog/);
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("A1: a retired skill", () => {
  beforeEach(() => start(`${BASE_POLICY}\n[skills]\nto-spec = { lifecycle = "retired", since = "2026-11-01" }\n`));

  it("is refused without writing a dead rule", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("give", "skill:to-spec", "--agent", "claude", "--json");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("item_retired");
    expect(out.unchanged[0]!.reason).toContain("retires skill:to-spec");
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
    const r = await cmd("target", "add", "contoso", "--repos", "github.com/acme/billing-worker");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toContain("contoso = { repos =");
  });

  it("retires a skill that is not given anywhere", async () => {
    await cmd("revoke", "skill:to-spec", "--to", "billing", "--yes");
    const r = await cmd("retire", "to-spec", "--yes");
    expect(r.code).toBe(0);
    expect(fx.remotePolicy()).toMatch(/to-spec = \{ lifecycle = "retired"/);
  });
});

describe("use-plugin", () => {
  it("prints a deprecation and writes nothing", async () => {
    start(BASE_POLICY, { "devices/macbook.toml": PLUGIN });
    installClaudePlugin(fx.home, "org-skills@acme", ["executing-plans", "to-spec"]);
    const head = git(fx.bare, "rev-parse", "main");
    const before = fx.policy();
    const r = await cmd("use-plugin", "skill:to-spec", "--agent", "claude", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.status).toBe("no_change");
    expect(out.unchanged[0]!.reason).toContain("use-plugin is deprecated");
    expect(fx.policy()).toBe(before);
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("plugin items", () => {
  const entry = (agent: string, id: string, name: string, marketplace?: string) =>
    `[[plugins]]\nagent = "${agent}"\nid = "${id}"\nname = "${name}"\n${marketplace ? `marketplace = "${marketplace}"\n` : ""}scope = "user"\nprojects = []\nenabled = true\nskills = []\nmcp = []\n`;
  const claude = (id: string) => entry("claude", id, id.split("@")[0]!, id.split("@")[1]);
  const inventory = {
    "devices/macbook.toml": claude("foo@m1") + claude("foo@m2") + claude("superpowers@agentcfg-superpowers") + entry("pi", "../pkg", "@scope/pkg"),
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
    start(BASE_POLICY, { "devices/macbook.toml": claude("bar@m1") });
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
    start(`${BASE_POLICY}\n[agents.cursor]\nextends = "generic"\n`, { "devices/macbook.toml": claude("bar@m1") });
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("deny", "plugin:bar", ...agent, "--repo", "billing-worker", "--yes", "--json");
    const out = json(r.stdout);
    expect(out.status).toBe(status);
    if (status === "applied") return expect(out.needs_you.filter((n) => n.reason_code === "cannot_enforce")).toEqual([]);
    expect(out.needs_you[0]!.reason_code).toBe("cannot_enforce");
    expect(git(fx.bare, "rev-parse", "main")).toBe(head);
  });
});

describe("--repo by path or URL", () => {
  beforeEach(() => start(BASE_POLICY));

  const checkout = (owner: string, origin = true) => {
    const dir = join(fx.home, "work", owner, "app");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    if (origin) git(dir, "remote", "add", "origin", `git@github.com:${owner}/app.git`);
    return dir;
  };
  const deny = (repo: string) => cmd("deny", "skill:pr", "--agent", "codex", "--repo", repo, "--yes", "--json");
  const commits = (since: string) => git(fx.bare, "rev-list", "--count", `${since}..main`);

  it("registers a target named after the checkout in the same commit as the rule", async () => {
    const dir = checkout("acme");
    mkdirSync(join(dir, "src"));
    const out = json((await deny(join(dir, "src"))).stdout);
    expect(out.status).toBe("applied");
    const diff = git(fx.bare, "show", out.commit, "--", "agentcfg.toml");
    expect(diff).toMatch(/^\+app\s+= \{ repos = "github.com\/acme\/app" \}$/m);
    expect(diff).toContain('+deny = ["skill:pr"]\n+to = { repos = "github.com/acme/app", agents = ["codex"] }');
    expect(out.changed.map((c) => c.operation)).toEqual(["target_add", "deny"]);
    expect(out.changed[0]!.summary).toContain("Added target app");
  });

  it("writes no target when the rule changes nothing", async () => {
    const head = git(fx.bare, "rev-parse", "main");
    const r = await cmd("deny", "skill:to-spec", "--agent", "codex", "--repo", checkout("acme"), "--yes", "--json");
    expect(json(r.stdout).status).toBe("no_change");
    expect(fx.policy()).not.toContain("github.com/acme/app");
    expect(commits(head)).toBe("0");
  });

  it.each([
    ["a path that is not a git checkout", (d: string) => (mkdirSync(d, { recursive: true }), d), "not inside a git checkout"],
    ["a path that has no origin", () => checkout("acme", false), "has no origin remote"],
    ["a URL with no repo path", () => "https://github.com", "names no repo path"],
  ])("refuses %s", async (_n, make, text) => {
    const arg = make(join(fx.home, "work", "acme", "app"));
    const head = git(fx.bare, "rev-parse", "main");
    const out = json((await deny(arg)).stdout);
    expect(out.needs_you[0]!.reason_code).toBe("unknown_repo");
    expect(out.unchanged[0]!.reason).toContain(text);
    expect(commits(head)).toBe("0");
  });

  it.each([[["sync", "--here"]], [["sync"]], [["hook", "sync", "--checkout", "<dir>"]]])("%j in a checkout outside the search roots renders it, records it and lists it by folder name", async (argv) => {
    fx.restore();
    start(`${BASE_POLICY}\n[[rule]]\ndeny = ["plugin:bar"]\nto = { repos = "github.com/acme/app", agents = ["claude"] }\n`);
    installClaudePlugin(fx.home, "bar@m1", []);
    const dir = checkout("acme");
    await run(argv.map((a) => (a === "<dir>" ? dir : a)), { ...fx.deps, cwd: dir });
    expect(JSON.parse(readFileSync(join(dir, ".claude/settings.local.json"), "utf8"))).toEqual({ enabledPlugins: { "bar@m1": false } });
    const state = JSON.parse(readFileSync(join(fx.home, ".config/agentcfg/owned.json"), "utf8")) as { keys: Record<string, string> };
    expect(JSON.parse(state.keys["seen:github.com/acme/app"]!)).toEqual({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" });
    const ws = (await loadWorkspace(fx.deps)) as Workspace;
    expect(ws.repos).toContainEqual({ identity: "github.com/acme/app", names: ["app"] });
  });

  it.each([
    ["a timer or watcher sync started in a checkout", ["hook", "sync"], false],
    ["an agent-hook sync whose checkout is the home directory", ["hook", "sync", "--checkout", "<home>"], true],
  ])("%s does not render or record it", async (_n, argv, atHome) => {
    fx.restore();
    start(`${BASE_POLICY}\n[[rule]]\ndeny = ["plugin:bar"]\nto = { repos = "github.com/acme/app", agents = ["claude"] }\n`);
    installClaudePlugin(fx.home, "bar@m1", []);
    const dir = atHome ? fx.home : checkout("acme");
    if (atHome) {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "remote", "add", "origin", "git@github.com:acme/app.git");
    }
    await run(argv.map((a) => (a === "<home>" ? dir : a)), { ...fx.deps, cwd: dir });
    expect(existsSync(join(dir, ".claude/settings.local.json"))).toBe(false);
    const state = JSON.parse(readFileSync(join(fx.home, ".config/agentcfg/owned.json"), "utf8")) as { keys: Record<string, string> };
    expect(state.keys["seen:github.com/acme/app"]).toBeUndefined();
  });

  const appSkill = `${BASE_POLICY}\n[[rule]]\ngive = ["skill:grill-with-docs"]\nto = { repos = "github.com/acme/app" }\n`;
  const hooked = (dir: string) => existsSync(join(dir, ".git/hooks/post-checkout"));

  it("a full sync keeps the links a session sync placed in a checkout outside the search roots, and neither installs a git hook there", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    const link = join(dir, ".claude/skills/grill-with-docs");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    expect(existsSync(link)).toBe(true);
    expect(hooked(dir)).toBe(false);
    await run(["hook", "sync"], fx.deps);
    expect(existsSync(link)).toBe(true);
    expect(hooked(dir)).toBe(false);
    expect(hooked(fx.billing)).toBe(true);
  });

  const seenAt = (dir: string) =>
    writeFileSync(join(fx.home, ".config/agentcfg/owned.json"), JSON.stringify({ keys: { "seen:github.com/acme/app": JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" }) } }));

  it("a command's own sync renders a new repo rule into a recorded checkout", async () => {
    const dir = checkout("acme");
    seenAt(dir);
    expect(json((await cmd("give", "skill:grill-with-docs", "--repo", dir, "--yes", "--json")).stdout).status).toBe("applied");
    expect(existsSync(join(dir, ".claude/skills/grill-with-docs"))).toBe(true);
    expect(hooked(dir)).toBe(false);
  });

  it.each([
    ["no longer exists", (dir: string) => join(dir, "gone")],
    ["has another origin", (dir: string) => (git(dir, "remote", "set-url", "origin", "git@github.com:other/app.git"), dir)],
  ])("a full sync skips a recorded checkout that %s", async (_n, move) => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    seenAt(move(dir));
    await run(["hook", "sync"], fx.deps);
    expect(existsSync(join(dir, ".claude/skills/grill-with-docs"))).toBe(false);
  });

  it("a full sync keeps the links in a recorded checkout git cannot read, and reports it", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    const link = join(dir, ".claude/skills/grill-with-docs");
    await run(["hook", "sync", "--checkout", dir], { ...fx.deps, cwd: dir });
    expect(existsSync(link)).toBe(true);
    appendFileSync(join(dir, ".git/config"), "\n[broken\n");
    const out = json((await cmd("sync", "--json")).stdout);
    expect(existsSync(link)).toBe(true);
    expect(out.needs_you).toContainEqual(expect.objectContaining({ reason_code: "checkout_unreadable" }));
  });

  it("reports a skill folder checked out as a file and links nothing into it", async () => {
    fx.restore();
    start(appSkill);
    const dir = checkout("acme");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude/skills"), "../.agents/skills");
    const out = json((await run(["sync", "--here", "--json"], { ...fx.deps, cwd: dir })).stdout);
    expect(readFileSync(join(dir, ".claude/skills"), "utf8")).toBe("../.agents/skills");
    expect(out.needs_you).toContainEqual(expect.objectContaining({ reason_code: "skill_root_not_folder" }));
    expect(out.needs_you.map((n) => n.reason_code)).not.toContain("link_failed");
  });

  it("a dry run plans the recorded checkouts a sync renders, and not a home directory", async () => {
    fx.restore();
    start(`${appSkill}\n[[rule]]\ngive = ["skill:to-spec"]\nto = { repos = "github.com/acme/home" }\n`);
    const dir = checkout("acme");
    seenAt(dir);
    git(fx.home, "init", "-q", "-b", "main");
    git(fx.home, "remote", "add", "origin", "git@github.com:acme/home.git");
    const scopes = json((await run(["sync", "--dry-run", "--json"], fx.deps)).stdout).effect.map((e) => e.scope);
    expect(scopes).toContain("repo:github.com/acme/app");
    expect(scopes).not.toContain("repo:github.com/acme/home");
  });

  it("skips a malformed seen record and keeps the others", async () => {
    const dir = checkout("acme");
    const keys = { "seen:github.com/bad/app": "{", "seen:github.com/acme/app": JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" }) };
    writeFileSync(join(fx.home, ".config/agentcfg/owned.json"), JSON.stringify({ keys }));
    const ws = (await loadWorkspace(fx.deps)) as Workspace;
    expect(ws.repos).toContainEqual({ identity: "github.com/acme/app", names: ["app"] });
  });

  const twoApps = (targets = "") => {
    if (targets) {
      fx.restore();
      start(BASE_POLICY.replace('pi-only     = { agents = ["pi"] }', `$&\n${targets}`));
    }
    const dirs = { acme: checkout("acme"), other: checkout("other") };
    const seen = (dir: string) => JSON.stringify({ path: dir, lastSeen: "2026-11-01T12:00:00.000Z" });
    writeFileSync(join(fx.home, ".config/agentcfg/owned.json"), JSON.stringify({ keys: { "seen:github.com/acme/app": seen(dirs.acme), "seen:github.com/other/app": seen(dirs.other) } }));
    return dirs;
  };

  it.each([
    ["no target has the name", "", () => "app", "ambiguous_repo", "github.com/acme/app and github.com/other/app"],
    ["a target has the exact name", 'app = { repos = "github.com/acme/app" }', () => "app", null, 'to = { repos = "github.com/acme/app", agents = ["codex"] }'],
    ["both automatic names are taken", 'app = { repos = "github.com/x/app" }\nother-app = { repos = "github.com/y/app" }', (d: { other: string }) => d.other, "ambiguous_repo", "no free target name"],
  ])("when two repos share a folder name and %s", async (_n, targets, arg, refusal, text) => {
    const dirs = twoApps(targets);
    const head = git(fx.bare, "rev-parse", "main");
    const out = json((await deny(arg(dirs))).stdout);
    if (refusal) {
      expect(out.needs_you[0]!.reason_code).toBe(refusal);
      expect(out.unchanged[0]!.reason).toContain(text);
      return expect(commits(head)).toBe("0");
    }
    expect(out.status).toBe("applied");
    expect(git(fx.bare, "show", out.commit, "--", "agentcfg.toml")).toContain(text);
  });

  it("a URL or path picks one of two repos that share a folder name", async () => {
    const { acme } = twoApps();
    expect(json((await deny("https://github.com/other/app.git")).stdout).status).toBe("applied");
    expect(fx.remotePolicy()).toMatch(/^app\s+= \{ repos = "github.com\/other\/app" \}$/m);
    const out = json((await deny(acme)).stdout);
    expect(out.changed.map((c) => c.summary)).toEqual(["Added target acme-app for github.com/acme/app", "Denied skill:pr for Codex in acme-app"]);
    expect(fx.remotePolicy()).toMatch(/^acme-app\s+= \{ repos = "github.com\/acme\/app" \}$/m);
  });
});

describe("a rule that leaves an older rule deciding nothing", () => {
  beforeEach(() => start(BASE_POLICY));

  it("drops the older rule in the same commit and reports it", async () => {
    const r = await cmd("deny", "skill:to-spec", "--repo", "billing-worker", "--yes", "--json");
    expect(r.code).toBe(0);
    const out = json(r.stdout);
    expect(out.changed).toContainEqual(expect.objectContaining({ operation: "prune", summary: expect.stringMatching(/Dropped skill:to-spec from .*give skill:to-spec/) }));
    expect(fx.policy()).toContain('deny = ["skill:to-spec"]');
    expect(fx.policy()).not.toContain('give = ["skill:to-spec"]');
    expect(git(fx.bare, "log", "--format=%s", "main")).toMatch(/Denied skill:to-spec.*\. Dropped 1 redundant rule item/);
  });
});
