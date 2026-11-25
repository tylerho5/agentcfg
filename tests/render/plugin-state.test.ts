import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadRegistry } from "../../src/agents/registry.js";
import { checkoutAt } from "../../src/device.js";
import type { PluginEntry } from "../../src/inventory.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { parkOverlays } from "../../src/overlay.js";
import { pluginsAt } from "../../src/render/plugin-state.js";
import { applyOverrides } from "../../src/render/overrides.js";
import { planPlugins } from "../../src/render/plugins.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let repo: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  repo = join(home, "code/app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [join(home, "code")]: true }));
  write(join(home, ".codex/config.toml"), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`);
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
const piOff = (source: string) => ({ source, autoload: false, extensions: ["!**"], skills: ["!**"], prompts: ["!**"], themes: ["!**"] });

it.each([
  {
    agent: "claude" as const,
    plugins: (r: string) => [entry("claude", "on@m"), entry("claude", "off@m", { enabled: false }), entry("claude", "proj@m", { scope: "project", projects: [r], enabled: false })],
    files: {
      ".claude/settings.json": JSON.stringify({ enabledPlugins: { "off@m": true } }),
      ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "on@m": false } }),
    },
    commit: [".claude/settings.json"],
    user: { "on@m": false },
    here: { "off@m": true, "proj@m": false },
  },
  {
    agent: "codex" as const,
    plugins: () => [entry("codex", "on@m"), entry("codex", "off@m", { enabled: false })],
    files: { ".codex/config.toml": `[plugins."on@m"]\nenabled = false\n\n[plugins."off@m"]\nenabled = true\n` },
    commit: [".codex/config.toml"],
    user: { "on@m": false },
    // a clean tracked file agentcfg can edit under skip-worktree is not read-only
    here: { "off@m": false },
  },
  {
    agent: "pi" as const,
    plugins: () => [entry("pi", "npm:on"), entry("pi", "npm:off", { enabled: false })],
    files: { ".pi/settings.json": JSON.stringify({ packages: [piOff("npm:on"), "npm:off"] }) },
    commit: [],
    user: { "npm:on": false },
    here: { "npm:off": false },
  },
])("$agent: checkout entries decide over user scope, and the deciding file's tracking is reported", async ({ agent, plugins, files, commit, user, here }) => {
  for (const [rel, text] of Object.entries(files)) write(join(repo, rel), text);
  if (commit.length) {
    git(repo, "add", "-f", ...commit);
    git(repo, "commit", "-q", "-m", "team settings");
  }
  const { policy } = parsePolicy("", []);
  const args = { registry: loadRegistry(policy), agents: [agent], inventory: { device: "t", observedAt: "", plugins: plugins(repo), external: {} } };
  const tracked = (s: Awaited<ReturnType<typeof pluginsAt>>) => Object.fromEntries([...(s[agent] ?? new Map())].map(([id, v]) => [id, v.tracked]));

  expect(tracked(await pluginsAt({ ...args, checkout: null }))).toEqual(user);
  expect(tracked(await pluginsAt({ ...args, checkout: await checkoutAt(repo) }))).toEqual(here);
});

it("a parked tracked file keeps its tracked marker and shows the file's value, not the plan's", async () => {
  write(join(repo, ".pi/settings.json"), JSON.stringify({ packages: ["npm:off"] }));
  git(repo, "add", "-f", ".pi/settings.json");
  git(repo, "commit", "-q", "-m", "team settings");
  const { policy } = parsePolicy(`[plugins]\noff = { on = [{ agents = { except = ["pi"] } }, { agents = ["pi"], repos = { except = ["github.com/o/app"] } }] }\n`, []);
  const registry = loadRegistry(policy);
  const inventory = { device: "t", observedAt: "", plugins: [entry("pi", "npm:off", { name: "off" })], external: {} };
  const checkout = await checkoutAt(repo);
  const state = loadState();
  const plan = await planPlugins({ policy, inventory, registry, agents: ["pi"], state, checkout });
  await applyOverrides(plan.actions, state);
  const at = async () => (await pluginsAt({ registry, agents: ["pi"], inventory, checkout, plan: { policy, state } })).pi?.get("npm:off");
  expect(await at()).toBeUndefined();
  await parkOverlays(state, () => true, false);
  expect(await at()).toEqual({ tracked: true });
});
