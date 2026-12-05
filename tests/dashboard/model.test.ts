import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadRegistry } from "../../src/agents/registry.js";
import type { Workspace } from "../../src/commands/common.js";
import { checkoutAt, type Checkout } from "../../src/device.js";
import type { PluginEntry } from "../../src/inventory.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { grid, projects, toggle, USER_SCOPE, type Project, type Row } from "../../src/dashboard/model.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const entry = (agent: PluginEntry["agent"], id: string, over: Partial<PluginEntry> = {}): PluginEntry => ({
  agent, id, name: id.split("@")[0]!, marketplace: id.split("@")[1] ?? null, scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [], ...over,
});

const APP: Project = { name: "app", identity: "github.com/o/app", path: null };

function workspace(text: string, inventory: Record<string, PluginEntry[]> = {}, checkouts: Checkout[] = []): Workspace {
  const { policy, errors } = parsePolicy(text, ["alpha", "beta"]);
  expect(errors).toEqual([]);
  return {
    device: { device: "mac", repo: home, searchRoots: [], linkKind: "symlink" }, repo: home, text, policy,
    library: new Map([["alpha", "/lib/alpha"], ["beta", "/lib/beta"]]), checkouts, registry: loadRegistry(policy, {}), agents: ["claude", "codex", "pi"], repos: [],
    inventory: Object.fromEntries(Object.entries(inventory).map(([device, plugins]) => [device, { device, observedAt: "", plugins, external: {} }])),
    cwd: home, platform: process.platform,
  };
}

const states = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.item, Object.fromEntries(Object.entries(r.cells).map(([a, c]) => [a, c.state]))]));
const skills = (entries: string) => `[skills]\n${entries}\n`;
const plugins = (entries: string) => `[plugins]\n${entries}\n`;

it("lists user scope first, then groups and seen checkouts by name", () => {
  write(join(home, ".config/agentcfg/owned.json"), JSON.stringify({ keys: {
    "seen:github.com/o/app": JSON.stringify({ path: "/code/app", lastSeen: "2026-11-01T00:00:00.000Z" }),
    "seen:github.com/o/website": JSON.stringify({ path: "/code/site", lastSeen: "2026-11-01T00:00:00.000Z" }),
  } }));
  const ws = workspace(`[groups]\nweb = ["github.com/o/website"]\n`);
  expect(projects(ws)).toEqual([
    USER_SCOPE,
    { name: "app", identity: "github.com/o/app", path: "/code/app" },
    { name: "web", identity: "github.com/o/website", path: "/code/site" },
  ]);
});

it("user scope: marks plugin-delivered skills, observed plugins and entry-decided cells", async () => {
  const ws = workspace(skills("alpha = {}") + plugins('sp = { agents = { except = ["codex"] } }'), {
    mac: [entry("claude", "sp@m", { skills: ["brainstorming"] }), entry("codex", "sp@m"), entry("claude", "loose@m"), entry("codex", "loose@m", { enabled: false })],
    linux: [entry("pi", "npm:loose", { name: "loose" })],
  });
  const rows = await grid(ws, USER_SCOPE, "mac");
  expect(rows.map((r) => [r.group, r.item])).toEqual([
    ["plugin", "plugin:loose"], ["plugin", "plugin:sp"], ["skill", "skill:alpha"], ["skill", "skill:brainstorming"],
  ]);
  expect(states(rows)).toEqual({
    "plugin:loose": { claude: "observed", codex: "unset", pi: "unset" },
    "plugin:sp": { claude: "on", codex: "off", pi: "n/a" },
    "skill:alpha": { claude: "on", codex: "on", pi: "on" },
    "skill:brainstorming": { claude: "plugin", codex: "unset", pi: "unset" },
  });
  expect(rows[3]!.cells.claude!.readOnly).toEqual({ reason: "delivered by plugin:sp" });
  expect(rows[0]!.cells.codex!.readOnly).toBeNull();
  expect(rows[1]!.cells.pi!.readOnly).toEqual({ reason: "not installed for Pi" });
});

it("repo scope: a tracked project file, Pi's off-only lever and another device make cells read-only", async () => {
  const repo = join(home, "code/app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
  write(join(repo, ".claude/settings.json"), JSON.stringify({ enabledPlugins: { "team@m": true } }));
  git(repo, "add", "-f", ".claude/settings.json");
  git(repo, "commit", "-q", "-m", "team settings");
  const plugins = [entry("claude", "team@m", { enabled: false }), entry("pi", "npm:pk", { name: "pk", enabled: false })];
  const ws = workspace("", { mac: plugins, linux: plugins }, [await checkoutAt(repo)]);

  const rows = await grid(ws, { ...APP, path: repo }, "mac");
  const at = (item: string) => rows.find((r) => r.item === item)!.cells;
  expect(at("plugin:team").claude).toEqual({ state: "on", tracked: true, readOnly: { reason: "set by a tracked project file" } });
  expect(at("plugin:pk").pi!.readOnly).toEqual({ reason: "Pi can only turn a package off per repo" });
  expect(at("plugin:pk").claude).toEqual({ state: "n/a", tracked: false, readOnly: { reason: "not installed for Claude" } });

  const other = await grid(ws, { ...APP, path: repo }, "linux");
  expect(other.flatMap((r) => Object.values(r.cells).map((c) => c.readOnly?.reason))).toEqual(other.flatMap(() => Array(3).fill("view-only: another device")));
});

const ALL = ["claude", "codex", "pi"];
const APP_ID = "github.com/o/app";

it.each([
  { name: "gives an unset cell with --agent and --repo", text: "", project: APP, item: "skill:alpha", agents: ["claude"],
    want: { command: "give", item: "skill:alpha", agents: ["claude"], repo: APP_ID, argv: ["give", "skill:alpha", "--agent", "claude", "--repo", APP_ID] } },
  { name: "denies an observed-on plugin at user scope without --repo", text: "", project: USER_SCOPE, item: "plugin:loose", agents: ["claude"],
    want: { command: "deny", item: "plugin:loose", agents: ["claude"], argv: ["deny", "plugin:loose", "--agent", "claude"] } },
  { name: "sends no --repo for an all-agents toggle at user scope", text: "", project: USER_SCOPE, item: "skill:alpha", agents: ALL,
    want: { command: "give", item: "skill:alpha", argv: ["give", "skill:alpha"] } },
  { name: "leaves agents without the plugin out of a row toggle", text: "", project: APP, item: "plugin:loose", agents: ALL,
    want: { command: "deny", item: "plugin:loose", agents: ["claude"], repo: APP_ID, argv: ["deny", "plugin:loose", "--agent", "claude", "--repo", APP_ID] } },
  { name: "omits --agent for an all-agents toggle", text: "", project: APP, item: "skill:alpha", agents: ["pi", "claude", "codex"],
    want: { command: "give", item: "skill:alpha", repo: APP_ID, argv: ["give", "skill:alpha", "--repo", APP_ID] } },
  { name: "denies an on cell", text: skills("alpha = {}"), project: APP, item: "skill:alpha", agents: ["claude"],
    want: { command: "deny", item: "skill:alpha", agents: ["claude"], repo: APP_ID, argv: ["deny", "skill:alpha", "--agent", "claude", "--repo", APP_ID] } },
  { name: "gives a cell its entry leaves out", text: skills('alpha = { agents = { except = ["claude"] } }'), project: APP, item: "skill:alpha", agents: ["claude"],
    want: { command: "give", item: "skill:alpha", agents: ["claude"], repo: APP_ID, argv: ["give", "skill:alpha", "--agent", "claude", "--repo", APP_ID] } },
  { name: "refuses any read-only cell", text: "", project: USER_SCOPE, item: "skill:brainstorming", agents: ["claude"],
    want: { refused: true, reason: "delivered by plugin:loose" } },
  { name: "refuses a retired skill", text: skills('alpha = { lifecycle = "retired" }'), project: APP, item: "skill:alpha", agents: ["claude"],
    want: { refused: true, reason: "retired" } },
])("toggle $name", async ({ text, project, item, agents, want }) => {
  const ws = workspace(text, { mac: [entry("claude", "loose@m", { skills: ["brainstorming"] })] });
  expect(await toggle(ws, project, item, agents)).toEqual(want);
});

it("a project whose repo ships the skill shows the repo choice and cycles on, repo, off", async () => {
  const dir = join(home, "app");
  for (const s of ["alpha", "beta"]) write(join(dir, ".agents/skills", s, "SKILL.md"), `---\nname: ${s}\n---\n`);
  const co: Checkout = { path: dir, identity: APP.identity, worktrees: [dir] };
  const ws = workspace(skills(`alpha = { repo_copy = { agents = ["pi"], repos = ["${APP.identity}"] } }\nbeta = { agents = ["claude"] }`), {}, [co]);
  // Claude reads .claude/skills, where the repo ships nothing, so its cells switch on and off.
  expect(states(await grid(ws, APP, "mac"))).toEqual({
    "skill:alpha": { claude: "on", codex: "on", pi: "repo" },
    "skill:beta": { claude: "on", codex: "off", pi: "off" },
  });
  const argv = async (item: string, agent: string) => ((await toggle(ws, APP, item, [agent])) as { argv: string[] }).argv;
  const where = ["--repo", APP.identity!];
  expect(await argv("skill:alpha", "codex")).toEqual(["give", "skill:alpha", "--agent", "codex", ...where, "--repo-copy"]);
  expect(await argv("skill:alpha", "pi")).toEqual(["deny", "skill:alpha", "--agent", "pi", ...where]);
  expect(await argv("skill:beta", "codex")).toEqual(["give", "skill:beta", "--agent", "codex", ...where]);
  expect(await argv("skill:alpha", "claude")).toEqual(["deny", "skill:alpha", "--agent", "claude", ...where]);
});

it("a skill only repos ship cycles repo, off, read from the device's record when no checkout is here", async () => {
  const ws = workspace("");
  ws.policy = parsePolicy(skills('executing-plans = { agents = { except = ["codex"] } }'), ["alpha", "beta"], {}, undefined, ["executing-plans"]).policy;
  ws.inventory.mac = { device: "mac", observedAt: "", plugins: [], external: {
    [`repo-skills:${APP.identity}`]: { agents: ["codex", "pi"], provides: ["skill:executing-plans"] },
  } };
  expect(states(await grid(ws, APP, "mac"))["skill:executing-plans"]).toEqual({ claude: "on", codex: "off", pi: "repo" });
  const argv = async (agent: string) => ((await toggle(ws, APP, "skill:executing-plans", [agent])) as { argv: string[] }).argv;
  expect(await argv("pi")).toEqual(["deny", "skill:executing-plans", "--agent", "pi", "--repo", APP.identity]);
  expect(await argv("codex")).toEqual(["give", "skill:executing-plans", "--agent", "codex", "--repo", APP.identity]);
});

it("a row toggle follows the cells whose repo ships the item", async () => {
  const dir = join(home, "app");
  write(join(dir, ".agents/skills/alpha/SKILL.md"), "---\nname: alpha\n---\n");
  const co: Checkout = { path: dir, identity: APP.identity, worktrees: [dir] };
  const ws = workspace(skills(`alpha = { repo_copy = { agents = ["codex", "pi"], repos = ["${APP.identity}"] } }`), {}, [co]);
  // Claude's cell is on and does not cycle; Codex and Pi use the repo's copy, so the row goes off next.
  expect(((await toggle(ws, APP, "skill:alpha", ALL)) as { argv: string[] }).argv).toEqual(["deny", "skill:alpha", "--repo", APP.identity]);
});
