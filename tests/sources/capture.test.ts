import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, expect, it } from "vitest";
import { activeAgents, loadRegistry } from "../../src/agents/registry.js";
import { checkoutAt } from "../../src/device.js";
import { discoverExternal } from "../../src/external.js";
import type { DeviceInventory, PluginEntry } from "../../src/inventory.js";
import { addRule } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyOverrides } from "../../src/render/overrides.js";
import { planPlugins } from "../../src/render/plugins.js";
import { captureNative, sourcePlugins } from "../../src/sources/capture.js";
import { pinTree } from "../../src/sources/cache.js";
import { loadState, type State } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ENV_KEYS.slice(2)) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ENV = {};
const PIN = "a".repeat(40);
const OWN = "superpowers@agentcfg-superpowers";
type Agent = "claude" | "codex" | "pi";

const claudeInstalled = () => join(home, ".claude", "plugins", "installed_plugins.json");
const claudeSettings = () => join(home, ".claude", "settings.json");
const codexConfig = () => join(home, ".codex", "config.toml");
const piSettings = () => join(home, ".pi", "agent", "settings.json");

const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const putJson = (file: string, v: unknown) => put(file, JSON.stringify(v, null, 2) + "\n");

// Leaves the agent's files the way an in-agent switch-off would.
const KEY: Record<Agent, string> = { claude: OWN, codex: OWN, pi: pinTree("superpowers", PIN) };
const OBSERVE: Record<Agent, () => void> = {
  claude: () => {
    putJson(claudeInstalled(), { plugins: { [OWN]: [{ scope: "user" }] } });
    putJson(claudeSettings(), { enabledPlugins: { [OWN]: false } });
  },
  codex: () => put(codexConfig(), stringifyToml({ plugins: { [OWN]: { enabled: false } } })),
  pi: () => putJson(piSettings(), { packages: ["npm:foo"] }),
};

const policyText = () => {
  const text = [
    "[sources.superpowers]",
    'repo = "https://example.com/sp.git"',
    `pin = "${PIN}"`,
    'modes = { claude = "native", codex = "native", pi = "native" }',
    "",
    "[targets]",
    'everywhere = { repos = "*" }',
    "",
  ].join("\n");
  return addRule(text, { verb: "give", items: ["source:superpowers"], to: "everywhere" }).text;
};

const parse = (text: string) => {
  const { policy, errors } = parsePolicy(text, [], { superpowers: [] });
  expect(errors).toEqual([]);
  return policy;
};

const owned = (agent: Agent, enabled = true): State => ({
  file: join(home, "owned.json"),
  links: {},
  hashes: {},
  keys: { [`native:superpowers:${agent}`]: JSON.stringify({ key: KEY[agent], pin: PIN, enabled }) },
});

it.each(["claude", "codex", "pi"] as const)("%s: an in-agent switch-off becomes a deny rule", (agent) => {
  OBSERVE[agent]();
  const text = policyText();
  const state = owned(agent);
  const cap = captureNative(text, parse(text), state, ENV);

  const rules = parse(cap.text).rules.filter((r) => r.verb === "deny");
  expect(rules).toEqual([expect.objectContaining({ items: ["source:superpowers"], to: { agents: [agent] } })]);
  expect(cap.changes).toHaveLength(1);
  expect(cap.effects).toEqual([
    expect.objectContaining({ item: "source:superpowers", agent, layer: "policy", before: "given", after: "denied" }),
  ]);
  const key = state.keys[`native:superpowers:${agent}`];
  if (agent === "pi") expect(key).toBeUndefined();
  else expect(JSON.parse(key!)).toMatchObject({ enabled: false });
});

it.each([
  ["claude", () => put(claudeInstalled(), '{"plugins": {')],
  ["codex", () => put(codexConfig(), "[plugins.\n")],
  ["pi", () => put(piSettings(), "")],
] as const)("%s: a config caught half-written is not read as a switch-off", (agent, halfWritten) => {
  halfWritten();
  const text = policyText();
  const cap = captureNative(text, parse(text), owned(agent), ENV);
  expect([cap.text, cap.changes]).toEqual([text, []]);
});

it.each(["claude", "codex", "pi"] as const)("%s: an install agentcfg never made is not captured", (agent) => {
  OBSERVE[agent]();
  const text = policyText();
  const state: State = { file: join(home, "owned.json"), links: {}, hashes: {}, keys: {} };
  const cap = captureNative(text, parse(text), state, ENV);
  expect(cap.text).toBe(text);
  expect(cap.changes).toEqual([]);
  expect(cap.effects).toEqual([]);
});

it.each(["claude", "codex", "pi"] as const)("%s: a switch-off agentcfg made itself is not captured", (agent) => {
  if (agent === "claude") OBSERVE.claude();
  const text = policyText();
  const state = owned(agent, false);
  const before = JSON.stringify(state.keys);
  const cap = captureNative(text, parse(text), state, ENV);
  expect(cap.text).toBe(text);
  expect(cap.changes).toEqual([]);
  expect(cap.effects).toEqual([]);
  expect(JSON.stringify(state.keys)).toBe(before);
});

it("a source still switched on in the agent is left alone", () => {
  putJson(claudeInstalled(), { plugins: { [OWN]: [{ scope: "user" }] } });
  putJson(claudeSettings(), { enabledPlugins: { [OWN]: true } });
  const text = policyText();
  const cap = captureNative(text, parse(text), owned("claude"), ENV);
  expect(cap.text).toBe(text);
  expect(existsSync(codexConfig())).toBe(false);
});

it("external skips a source plugin only for the agent agentcfg manages it in", async () => {
  putJson(join(home, "installed.json"), {
    plugins: {
      "superpowers@claude-plugins-official": [{ scope: "user" }],
      "other@x": [{ scope: "user" }],
    },
  });
  put(codexConfig(), stringifyToml({ plugins: { "superpowers@claude-plugins-official": { enabled: true } } }));
  const device = { device: "t", repo: join(home, "policy"), searchRoots: [], linkKind: "symlink" as const };
  const found = await discoverExternal(device, {
    env: {},
    pluginsFile: join(home, "installed.json"),
    managedSettingsFile: join(home, "none.json"),
    run: async () => ({ status: 1, stdout: "", stderr: "" }),
    checkouts: [],
    managedPlugins: { claude: ["superpowers"] },
  });
  expect(found["plugin:other"]?.agents).toEqual(["claude"]);
  expect(found["plugin:superpowers"]?.agents).toEqual(["codex"]);
});


it("sourcePlugins names what agentcfg manages per agent and which plugins copy a source", () => {
  const text = [
    "[sources.superpowers]",
    'repo = "https://example.com/sp.git"',
    `pin = "${PIN}"`,
    'modes = { claude = "native", codex = "flat", pi = "native" }',
    'native = { claude = "superpowers@claude-plugins-official", pi = "git:github.com/obra/superpowers" }',
    "",
    "[sources.tools]",
    'repo = "https://example.com/tools.git"',
    `pin = "${PIN}"`,
    "",
  ].join("\n");
  putJson(join(pinTree("tools", PIN), ".claude-plugin", "plugin.json"), { name: "toolkit" });
  const state: State = {
    file: join(home, "owned.json"),
    links: {},
    hashes: {},
    keys: {
      "native:matt:claude": JSON.stringify({ key: "grilling@agentcfg-matt", pin: PIN, enabled: true }),
      "native:matt:pi": JSON.stringify({ key: "/p", pin: PIN, enabled: true }),
    },
  };
  const { policy, errors } = parsePolicy(text, [], { superpowers: [], tools: [] });
  expect(errors).toEqual([]);
  expect(sourcePlugins(policy, state, ENV)).toEqual({
    managed: { claude: ["grilling", "superpowers"] },
    aliases: { superpowers: ["superpowers"], toolkit: ["tools"] },
  });
});

const plugin = (agent: PluginEntry["agent"], id: string): PluginEntry => {
  const at = id.indexOf("@");
  return {
    agent, id, name: at > 0 ? id.slice(0, at) : id.replace(/^npm:/, ""), marketplace: at > 0 ? id.slice(at + 1) : null,
    scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [],
  };
};
const inventory = (...plugins: PluginEntry[]): DeviceInventory => ({ device: "t", observedAt: "", plugins, external: {} });
const pluginRule = (verb: string, agents?: string[], repos?: string) =>
  `[[rule]]\n${verb} = ["plugin:foo"]\nto = { ${[agents && `agents = ${JSON.stringify(agents)}`, repos && `repos = ${JSON.stringify(repos)}`].filter(Boolean).join(", ")} }\n`;
const PI_ON = "npm:foo";
const PI_OFF = { source: "npm:foo", extensions: [], skills: [], prompts: [], themes: [] };
const USER: Record<Agent, { id: string; write: (on: boolean) => void }> = {
  claude: { id: "foo@m1", write: (on) => putJson(claudeSettings(), { enabledPlugins: { "foo@m1": on } }) },
  codex: { id: "foo@m1", write: (on) => put(codexConfig(), stringifyToml({ plugins: { "foo@m1": { enabled: on } } })) },
  pi: { id: "npm:foo", write: (on) => putJson(piSettings(), { packages: [on ? PI_ON : PI_OFF] }) },
};
const withPrior = (agent: Agent, value: boolean, wrote: boolean): State => ({
  file: join(home, "owned.json"), links: {}, hashes: {},
  keys: { [`pluginprior:${agent}:${USER[agent].id}`]: JSON.stringify({ value, wrote }) },
});

it.each([
  { agent: "claude", rules: pluginRule("give", undefined, "*"), now: false, after: [["give", undefined], ["deny", ["claude"]]] },
  { agent: "codex", rules: pluginRule("give", ["codex"]), now: false, after: [["deny", ["codex"]]] },
  { agent: "pi", rules: pluginRule("deny", ["pi"]), now: true, after: [["give", ["pi"]]] },
  { agent: "claude", rules: pluginRule("give", undefined, "*") + pluginRule("deny", ["claude"]), now: true, after: [["give", undefined]] },
] as const)("$agent: a managed user-scope plugin turned $now in the agent becomes a rule for that agent", ({ agent, rules, now, after }) => {
  const prior = { value: now, wrote: !now };
  USER[agent].write(now);
  const state = withPrior(agent, prior.value, prior.wrote);
  const cap = captureNative(rules, parse(rules), state, ENV, inventory(plugin(agent, USER[agent].id)));

  expect(parse(cap.text).rules.map((r) => [r.verb, typeof r.to === "string" ? r.to : r.to.agents])).toEqual(after);
  expect(cap.changes).toEqual([expect.objectContaining({ operation: "capture", item: "plugin:foo" })]);
  expect(cap.effects).toEqual([
    expect.objectContaining({ item: "plugin:foo", agent, scope: "user", layer: "policy", before: now ? "denied" : "given", after: now ? "given" : "denied" }),
  ]);
  expect(JSON.parse(state.keys[`pluginprior:${agent}:${USER[agent].id}`]!)).toEqual(prior);
});

it.each([
  { name: "an all-agents deny", rules: pluginRule("give", ["claude"]) + pluginRule("deny", undefined, "*"), line: 4, text: "deny plugin:foo to every agent" },
  { name: "an only that leaves the agent out", rules: pluginRule("only", ["codex"]), line: 1, text: "only plugin:foo to codex" },
])("a switch-on that $name still decides writes no rule and goes under Needs you", ({ rules, line, text }) => {
  USER.claude.write(true);
  const state = withPrior("claude", true, false);
  const cap = captureNative(rules, parse(rules), state, ENV, inventory(plugin("claude", "foo@m1")));
  expect(cap.text).toBe(rules);
  expect(cap.changes).toEqual([]);
  expect(cap.needsYou).toEqual([expect.objectContaining({ reason_code: "capture_blocked", agent: "claude", scope: "user" })]);
  expect(cap.needsYou[0]!.action).toContain(`agentcfg.toml:${line} (${text})`);
  expect(cap.needsYou[0]!.action).toContain("switch it back");
});

it("a flip in the agent of a value the rule already matched is captured, not reverted", async () => {
  USER.claude.write(true);
  const give = pluginRule("give", ["claude"]);
  const inv = inventory(plugin("claude", "foo@m1"));
  const render = async (text: string) => {
    const policy = parse(text);
    const registry = loadRegistry(policy);
    const state = loadState();
    const plan = await planPlugins({ policy, inventory: inv, registry, agents: activeAgents(policy).filter((a) => registry[a]), state, checkout: null });
    await applyOverrides(plan.actions, state);
  };
  await render(give);
  USER.claude.write(false);

  const state = loadState();
  const cap = captureNative(give, parse(give), state, ENV, inv);
  expect(parse(cap.text).rules.map((r) => [r.verb, typeof r.to === "string" ? r.to : r.to.agents])).toEqual([["deny", ["claude"]]]);
  await render(cap.text);
  expect(JSON.parse(readFileSync(claudeSettings(), "utf8"))).toEqual({ enabledPlugins: { "foo@m1": false } });
});

it.each([
  { name: "a plugin no rule manages", rules: "", now: false },
  { name: "a value agentcfg wrote", rules: pluginRule("give", ["claude"]), now: true },
  { name: "a pending rule change", rules: pluginRule("deny", ["claude"]), now: false },
])("$name is not captured", ({ rules, now }) => {
  USER.claude.write(now);
  const state = withPrior("claude", false, true);
  const before = JSON.stringify(state.keys);
  const cap = captureNative(rules, parse(rules), state, ENV, inventory(plugin("claude", "foo@m1")));
  expect(cap.text).toBe(rules);
  expect(cap.changes).toEqual([]);
  expect(JSON.stringify(state.keys)).toBe(before);
});

it.each([
  { agent: "claude", file: ".claude/settings.local.json", id: "foo@m1", hand: (f: string) => putJson(f, { enabledPlugins: { "foo@m1": true } }) },
  { agent: "pi", file: ".pi/settings.json", id: "npm:foo", hand: (f: string) => putJson(f, { packages: [PI_ON] }) },
  {
    agent: "pi", file: ".pi/settings.json", id: "npm:foo", same: true,
    hand: (f: string) => putJson(f, { packages: [{ themes: ["!**"], prompts: ["!**"], skills: ["!**"], extensions: ["!**"], autoload: false, source: "npm:foo" }] }),
  },
] as const)("$agent: a checkout entry the agent rewrote is left as it is and goes under Needs you only when its value changed", async ({ agent, file, id, hand, ...row }) => {
  const repo = join(home, "code/app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  putJson(join(home, ".pi/agent/trust.json"), { [join(home, "code")]: true });
  const rules = pluginRule("deny", [agent], "github.com/o/app");
  const policy = parse(rules);
  const registry = loadRegistry(policy);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const inv = inventory(plugin(agent, id));
  const sync = async () => {
    const state = loadState();
    const plan = await planPlugins({ policy, inventory: inv, registry, agents, state, checkout: await checkoutAt(repo) });
    const res = await applyOverrides(plan.actions, state);
    return [...plan.needsYou, ...res.needsYou];
  };
  await sync();
  const path = join(repo, file);
  hand(path);
  const edited = readFileSync(path, "utf8");

  const state = loadState();
  expect(captureNative(rules, policy, state, ENV, inv).text).toBe(rules);
  const needs = await sync();
  expect(readFileSync(path, "utf8")).toBe(edited);
  if ("same" in row) return expect(needs).toEqual([]);
  expect(needs).toEqual([expect.objectContaining({ reason_code: "plugin_changed_in_checkout", agent })]);
  expect(needs[0]!.action).toContain(path);
  expect(needs[0]!.action).toContain("plugin:foo");
});
