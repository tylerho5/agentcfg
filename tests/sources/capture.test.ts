import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverExternal } from "../../src/external.js";
import { addRule } from "../../src/policy/edit.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { mergeExternal } from "../../src/sync.js";
import { captureNative, sourcePluginNames } from "../../src/sources/capture.js";
import { pinTree } from "../../src/sources/cache.js";
import type { State } from "../../src/state.js";
import { tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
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

it("external skips source plugins", async () => {
  putJson(join(home, "installed.json"), {
    plugins: {
      "superpowers@claude-plugins-official": [{ scope: "user" }],
      "other@x": [{ scope: "user" }],
    },
  });
  const device = { device: "t", repo: join(home, "policy"), searchRoots: [], linkKind: "symlink" as const };
  const opts = {
    pluginsFile: join(home, "installed.json"),
    managedSettingsFile: join(home, "none.json"),
    run: async () => ({ status: 1, stdout: "", stderr: "" }),
    checkouts: [],
  };
  const all = await discoverExternal(device, opts);
  expect(Object.keys(all)).toEqual(expect.arrayContaining(["plugin:other", "plugin:superpowers"]));
  const found = await discoverExternal(device, { ...opts, sourcePlugins: ["superpowers"] });
  expect(found["plugin:other"]).toBeDefined();
  expect(found["plugin:superpowers"]).toBeUndefined();

  const e = { agents: ["claude"], provides: [] };
  expect(mergeExternal({ "plugin:superpowers": e }, {}, [], ["superpowers"])["plugin:superpowers"]).toBeUndefined();
  expect(mergeExternal({ "plugin:superpowers": e, "plugin:other": e }, {}, [], [])).toHaveProperty("plugin:superpowers");
});

it("sourcePluginNames reads native ids and owned claude keys", () => {
  const text = [
    "[sources.superpowers]",
    'repo = "https://example.com/sp.git"',
    `pin = "${PIN}"`,
    'modes = { claude = "native" }',
    'native = { claude = "superpowers@claude-plugins-official", pi = "git:github.com/obra/superpowers" }',
    "",
  ].join("\n");
  const state: State = {
    file: join(home, "owned.json"),
    links: {},
    hashes: {},
    keys: {
      "native:matt:claude": JSON.stringify({ key: "grilling@agentcfg-matt", pin: PIN, enabled: true }),
      "native:matt:pi": JSON.stringify({ key: "/p", pin: PIN, enabled: true }),
    },
  };
  expect(sourcePluginNames(parse(text), state)).toEqual(["grilling", "superpowers"]);
});
