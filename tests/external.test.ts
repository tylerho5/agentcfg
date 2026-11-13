import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { checkoutAt, type Device } from "../src/device.js";
import { checkControl, discoverExternal, parseConnectors, type ExternalOptions } from "../src/external.js";
import { writeExternal } from "../src/policy/edit.js";
import type { Rule } from "../src/policy/types.js";
import { git, initRepo, tempDir } from "./helpers/git.js";

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

let root: string;
let device: Device;
let opts: ExternalOptions;
let repoPath: string;
const claudeList = `Checking MCP server health…

claude.ai Gmail: https://gmail.example/mcp - ✔ Connected
plugin:Notion:notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected
claude.ai Google Calendar: https://cal.example/mcp - ! Needs authentication
`;

beforeEach(() => {
  root = tempDir();
  const plugin = join(root, "cache/org-skills");
  put(join(plugin, "skills/query-db/SKILL.md"), "x");
  put(join(plugin, "skills/executing-plans/SKILL.md"), "x");
  put(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { pg: { command: "pg" } } }));
  const mine = join(root, "cache/ember");
  put(join(mine, "skills/recall/SKILL.md"), "x");
  put(join(root, "installed.json"), JSON.stringify({
    version: 2,
    plugins: {
      "org-skills@acme": [{ scope: "user", installPath: plugin }],
      "ember@th-local": [{ scope: "user", installPath: mine }],
    },
  }));
  put(join(root, "managed.json"), JSON.stringify({ enabledPlugins: { "org-skills@acme": true } }));
  const codex = join(root, "codex");
  put(join(codex, "plugins/cache/claude-plugins-official/superpowers/7.0.0/skills/brainstorming/SKILL.md"), "x");
  put(join(codex, "plugins/cache/acme/org-skills/1.0.0/skills/query-db/SKILL.md"), "x");
  put(join(codex, "plugins/cache/x/off/1.0.0/skills/quiet/SKILL.md"), "x");
  put(join(codex, "config.toml"), [
    '[plugins."superpowers@claude-plugins-official"]', "enabled = true",
    '[plugins."org-skills@acme"]', "enabled = true",
    '[plugins."off@x"]', "enabled = false",
  ].join("\n"));
  const repo = initRepo({ origin: "git@github.com:acme/app.git" });
  put(join(repo, ".claude/skills/pr/SKILL.md"), "x");
  put(join(repo, ".claude/skills/lint/SKILL.md"), "x");
  put(join(repo, ".claude/skills/untracked/SKILL.md"), "x");
  put(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db" } } }));
  git(repo, "add", ".claude/skills/pr", ".claude/skills/lint", ".mcp.json");
  git(repo, "commit", "-q", "-m", "team files");
  device = { device: "t", repo: join(root, "policy"), searchRoots: [join(repo, "..")], linkKind: "symlink" };
  opts = {
    env: { CODEX_HOME: codex },
    sourceAliases: { superpowers: ["superpowers"] },
    pluginsFile: join(root, "installed.json"),
    managedSettingsFile: join(root, "managed.json"),
    run: async () => ({ status: 0, stdout: claudeList, stderr: "" }),
  };
  repoPath = repo;
});

const discover = async () => {
  return discoverExternal(device, { ...opts, checkouts: [await checkoutAt(repoPath)] });
};

describe("discoverExternal", () => {
  it("marks a managed plugin control none and lists what it provides", async () => {
    const e = (await discover())["plugin:org-skills"]!;
    expect(e).toMatchObject({ agents: ["claude", "codex"], scope: "everywhere", control: "none" });
    expect(e.owner).toMatch(/managed settings/);
    expect(e.provides).toEqual(["mcp:pg", "skill:org-skills:executing-plans", "skill:org-skills:query-db"]);
  });

  it("records an unmanaged plugin with the user as owner", async () => {
    expect((await discover())["plugin:ember"]).toMatchObject({ scope: "user", control: "none", owner: "user, installed plugin" });
  });

  it("records enabled Codex plugins with what their cached install provides", async () => {
    const all = await discover();
    expect(all["plugin:superpowers"]).toEqual({
      owner: "user, installed plugin", agents: ["codex"], scope: "user", control: "none",
      provides: ["skill:superpowers:brainstorming", "source:superpowers"],
    });
    expect(all["plugin:off"]).toBeUndefined();
  });

  it("lists claude.ai connectors and ignores other lines", async () => {
    const all = await discover();
    expect(Object.keys(all).filter((k) => k.startsWith("connector:"))).toEqual(["connector:Gmail", "connector:Google Calendar"]);
    expect(all["connector:Gmail"]!.control).toBe('off for all (connectors = "off")');
  });

  it("records tracked skill folders and .mcp.json servers by repo identity", async () => {
    const all = await discover();
    expect(all["repo-skills:github.com/acme/app"]).toMatchObject({
      scope: "repo:github.com/acme/app",
      provides: ["skill:lint", "skill:pr"],
      control: "personal copy wins a name clash; otherwise none",
    });
    expect(all["repo-mcp:github.com/acme/app"]).toMatchObject({ agents: ["claude"], provides: ["mcp:db"], control: "none" });
  });

  it.each([
    ["ENOENT", () => Promise.reject(Object.assign(new Error("x"), { code: "ENOENT" }))],
    ["timeout", () => Promise.reject(Object.assign(new Error("timed out"), { killed: true }))],
    ["EACCES", () => Promise.reject(Object.assign(new Error("x"), { code: "EACCES" }))],
    ["non-zero exit", () => Promise.resolve({ status: 1, stdout: "", stderr: "boom" })],
  ])("claude failure (%s) never throws and adds no connectors", async (_n, run) => {
    const all = await discoverExternal(device, { ...opts, run, checkouts: [] });
    expect(Object.keys(all).some((k) => k.startsWith("connector:"))).toBe(false);
    expect(all["plugin:org-skills"]).toBeDefined();
  });

  it("keeps previous connector entries when the query fails, and replaces them when it works", async () => {
    const previous = { "connector:Old": { owner: "claude.ai account", agents: ["claude"], scope: "everywhere", provides: ["mcp:claude.ai Old"], control: "x" } };
    const fail = () => Promise.reject(new Error("timeout"));
    expect((await discoverExternal(device, { ...opts, run: fail, checkouts: [], previous }))["connector:Old"]).toEqual(previous["connector:Old"]);
    const ok = await discoverExternal(device, { ...opts, checkouts: [], previous });
    expect(ok["connector:Old"]).toBeUndefined();
    expect(ok["connector:Gmail"]).toBeDefined();
  });

  it("ignores a repo .mcp.json without mcpServers", async () => {
    put(join(repoPath, ".mcp.json"), JSON.stringify({ version: 1 }));
    expect((await discover())["repo-mcp:github.com/acme/app"]).toBeUndefined();
  });

  it("writeExternal output is stable across runs", async () => {
    const first = writeExternal("[skills]\n", await discover());
    const second = writeExternal(first, await discover());
    expect(second).toBe(first);
  });
});

describe("checkControl", () => {
  const rule = (verb: Rule["verb"], item: string): Rule => ({ verb, items: [item], to: "all" });
  const entries = async () => discover();

  it("refuses a deny on a plugin skill, naming the entry", async () => {
    expect(checkControl(rule("deny", "skill:org-skills:query-db"), await entries())).toMatchObject({
      reason_code: "external_read_only",
      entry: "plugin:org-skills",
      item: "skill:org-skills:query-db",
      verb: "deny",
      owner: expect.stringMatching(/managed settings/),
    });
  });

  it.each([
    ["use_plugin", "skill:org-skills:executing-plans", false],
    ["give", "skill:org-skills:executing-plans", true],
    ["only", "skill:org-skills:executing-plans", true],
    ["deny", "skill:pr", true],
    ["deny", "mcp:db", true],
    ["deny", "mcp:claude.ai Gmail", true],
    ["deny", "skill:own", false],
    ["give", "source:superpowers", false],
    ["deny", "skill:brainstorming", true],
  ] as const)("%s %s refused=%s", async (verb, item, refused) => {
    expect(checkControl(rule(verb, item), await entries()) !== null).toBe(refused);
  });

  it("refuses turning off a source while a Codex plugin serves its skills", async () => {
    const off: Rule = { verb: "deny", items: ["source:superpowers", "skill:brainstorming"], to: "everywhere" };
    expect(checkControl(off, await entries())).toMatchObject({
      entry: "plugin:superpowers", item: "source:superpowers", owner_action: expect.stringMatching(/codex plugin remove/),
    });
  });

  it.each([
    ["deny", ["claude"], false],
    ["deny", ["codex"], true],
    ["only", ["claude"], true],
  ] as const)("%s source:superpowers to agents %j refused=%s", async (verb, agents, refused) => {
    const r: Rule = { verb, items: ["source:superpowers"], to: "t" };
    expect(checkControl(r, await entries(), new Set(), { agents: [...agents] }) !== null).toBe(refused);
  });

  it("lets a personal copy of a team skill name be given", async () => {
    expect(checkControl(rule("give", "skill:pr"), await entries(), new Set(["skill:pr"]))).toBeNull();
  });
});

describe("parseConnectors", () => {
  it.each([
    ["empty", "", []],
    ["garbage", "\u0000??\nnot a server\n: :\n", []],
    ["banner and non-connectors", "Checking MCP server health…\nfigma: npx figma - ✔ Connected\n", []],
    ["CRLF", "claude.ai Gmail: https://g/mcp - ✔ Connected\r\nclaude.ai Slack: https://s/mcp - ✘ Failed\r\n", ["Gmail", "Slack"]],
    ["unexpected status text", "claude.ai Notion: https://n/mcp - something new (beta)\n", ["Notion"]],
  ])("%s", (_n, stdout, names) => {
    expect(parseConnectors(stdout)).toEqual(names);
  });
});
