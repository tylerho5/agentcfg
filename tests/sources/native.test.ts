import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { setReach } from "../../src/policy/edit.js";
import { give, nowhere } from "../../src/policy/reach.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { ensurePinTree, fetchSource, pinTree, sourceRoot } from "../../src/sources/cache.js";
import { applyNative, planNative } from "../../src/sources/native.js";
import type { State } from "../../src/state.js";
import { tempDir } from "../helpers/git.js";
import { makeUpstream, type Upstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ENV = {};
const OWN = "superpowers@agentcfg-superpowers";
const ORIGINAL = "superpowers@claude-plugins-official";
const PI_ORIGINAL = "git:github.com/obra/superpowers";
type Agent = "claude" | "codex" | "pi";

const claudeInstalled = () => join(home, ".claude", "plugins", "installed_plugins.json");
const claudeSettings = () => join(home, ".claude", "settings.json");
const claudeMarkets = () => join(home, ".claude", "plugins", "known_marketplaces.json");
const codexConfig = () => join(home, ".codex", "config.toml");
const piSettings = () => join(home, ".pi", "agent", "settings.json");

const readJson = (file: string): Record<string, any> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const writeJson = (file: string, v: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
};
const readCodex = (): Record<string, any> => (existsSync(codexConfig()) ? parseToml(readFileSync(codexConfig(), "utf8")) : {});
const writeCodex = (doc: Record<string, any>) => {
  mkdirSync(dirname(codexConfig()), { recursive: true });
  writeFileSync(codexConfig(), stringifyToml(doc));
};

function claudeSet(key: string, enabled: boolean | null) {
  const inst = readJson(claudeInstalled());
  const set = readJson(claudeSettings());
  inst.plugins ??= {};
  set.enabledPlugins ??= {};
  if (enabled === null) {
    delete inst.plugins[key];
    delete set.enabledPlugins[key];
  } else {
    inst.plugins[key] ??= [{ scope: "user" }];
    set.enabledPlugins[key] = enabled;
  }
  writeJson(claudeInstalled(), inst);
  writeJson(claudeSettings(), set);
}

function codexSet(key: string, on: boolean) {
  const doc = readCodex();
  doc.plugins ??= {};
  if (on) doc.plugins[key] = { enabled: true };
  else delete doc.plugins[key];
  writeCodex(doc);
}

function marketSet(agent: "claude" | "codex", name: string, on: boolean) {
  if (agent === "claude") {
    const doc = readJson(claudeMarkets());
    if (on) doc[name] = { source: { source: "directory" } };
    else delete doc[name];
    writeJson(claudeMarkets(), doc);
    return;
  }
  const doc = readCodex();
  doc.marketplaces ??= {};
  if (on) doc.marketplaces[name] = { source_type: "local" };
  else delete doc.marketplaces[name];
  writeCodex(doc);
}

// Records each call and leaves the agent files the way the real CLI would.
function fakeRunner(fail: (args: string[]) => "exit" | "enoent" | null = () => null) {
  const calls: string[][] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const f = fail([cmd, ...args]);
    if (f === "enoent") throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
    if (f === "exit") return { status: 1, stdout: "", stderr: "boom" };
    const [, verb, key] = args;
    if ((cmd === "claude" || cmd === "codex") && args[1] === "marketplace") {
      const [, , sub, target] = args;
      marketSet(cmd, sub === "add" ? `agentcfg-${basename(target!)}` : target!, sub === "add");
    }
    if (cmd === "claude" && args[1] !== "marketplace") {
      if (verb === "install") claudeSet(key!, true);
      if (verb === "uninstall") claudeSet(key!, null);
      if (verb === "enable") claudeSet(key!, true);
      if (verb === "disable") claudeSet(key!, false);
    }
    if (cmd === "codex" && args[1] !== "marketplace") {
      if (verb === "add") codexSet(key!, true);
      if (verb === "remove") codexSet(key!, false);
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

const newState = (): State => ({ file: join(home, "owned.json"), links: {}, keys: {}, hashes: {} });

function policyText(url: string, pin: string, modes: Partial<Record<Agent, string>>, extra: { native?: Record<string, string>; adopt?: boolean } = {}) {
  const inline = (o: Record<string, string>) => `{ ${Object.entries(o).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ")} }`;
  const text = [
    "[sources.superpowers]",
    `repo = ${JSON.stringify(url)}`,
    `pin = "${pin}"`,
    `modes = ${inline(modes as Record<string, string>)}`,
    ...(extra.native ? [`native = ${inline(extra.native)}`] : []),
    ...(extra.adopt ? ["adopt = true"] : []),
    "",
  ].join("\n");
  return text;
}

const parse = (text: string) => {
  const { policy, errors } = parsePolicy(text, [], { superpowers: [] });
  expect(errors).toEqual([]);
  return policy;
};
const off = (text: string) => parse(setReach(text, "source:superpowers", nowhere()));
const noSource = () => parse("");

async function upstream(): Promise<{ up: Upstream; pin: string }> {
  const up = makeUpstream({ ".claude-plugin/plugin.json": '{ "name": "superpowers" }\n', "skills/brainstorming/SKILL.md": "b" });
  const pin = up.head();
  expect((await fetchSource("superpowers", up.url)).state).toBe("ok");
  expect(await ensurePinTree("superpowers", pin)).not.toBeNull();
  return { up, pin };
}

async function sync(policy: ReturnType<typeof parse>, state: State, run: Runner) {
  const plan = planNative(policy, state, ENV);
  const applied = await applyNative(plan.actions, state, run, ENV);
  return { plan, applied };
}

const CLI = {
  claude: { install: ["claude", "plugin", "install", OWN], uninstall: ["claude", "plugin", "uninstall", OWN] },
  codex: { install: ["codex", "plugin", "add", OWN], uninstall: ["codex", "plugin", "remove", OWN] },
};

it.each(["claude", "codex"] as const)("%s: install from the pinned tree", async (agent) => {
  const { up, pin } = await upstream();
  const state = newState();
  const { run, calls } = fakeRunner();
  const { plan, applied } = await sync(parse(policyText(up.url, pin, { [agent]: "native" })), state, run);
  expect(plan.actions.map((a) => [a.op, a.agent, a.key])).toEqual([["install", agent, OWN]]);
  expect(calls).toEqual([[agent, "plugin", "marketplace", "add", sourceRoot("superpowers")], CLI[agent].install]);
  const manifest = agent === "claude"
    ? readJson(join(sourceRoot("superpowers"), ".claude-plugin", "marketplace.json"))
    : readJson(join(sourceRoot("superpowers"), ".agents", "plugins", "marketplace.json"));
  expect(manifest.name).toBe("agentcfg-superpowers");
  expect(manifest.plugins).toHaveLength(1);
  const source = manifest.plugins[0].source;
  expect(typeof source === "string" ? source : source.path).toBe(`./pins/${pin}`);
  expect(JSON.parse(state.keys[`native:superpowers:${agent}`]!)).toMatchObject({ key: OWN, pin, enabled: true });
  expect(applied.effects).toEqual([expect.objectContaining({ item: "source:superpowers", agent, before: "absent", after: "enabled" })]);
  expect(applied.needsYou).toEqual([]);
});

it("pi: install appends the pinned tree and leaves the rest alone", async () => {
  const { up, pin } = await upstream();
  const before = '{\n  "theme": "dark",\n  "packages": [\n    "npm:foo"\n  ],\n  "defaultProjectTrust": "ask"\n}\n';
  mkdirSync(dirname(piSettings()), { recursive: true });
  writeFileSync(piSettings(), before);
  const state = newState();
  const { run, calls } = fakeRunner();
  await sync(parse(policyText(up.url, pin, { pi: "native" })), state, run);
  expect(calls).toEqual([]);
  const after = readFileSync(piSettings(), "utf8");
  expect(JSON.parse(after)).toEqual({ theme: "dark", packages: ["npm:foo", pinTree("superpowers", pin)], defaultProjectTrust: "ask" });
  expect(after.startsWith('{\n  "theme": "dark",\n  "packages": [\n    "npm:foo",')).toBe(true);
  expect(after.endsWith('  ],\n  "defaultProjectTrust": "ask"\n}\n')).toBe(true);
  expect(JSON.parse(state.keys["native:superpowers:pi"]!)).toMatchObject({ key: pinTree("superpowers", pin), pin, enabled: true });
});

it.each([
  ["claude", [["claude", "plugin", "disable", OWN]]],
  ["codex", [["codex", "plugin", "remove", OWN]]],
  ["pi", []],
] as const)("%s: off switches an owned install off", async (agent, expected) => {
  const { up, pin } = await upstream();
  const text = policyText(up.url, pin, { [agent]: "native" });
  const state = newState();
  await sync(parse(text), state, fakeRunner().run);
  const { run, calls } = fakeRunner();
  const { plan, applied } = await sync(off(text), state, run);
  expect(plan.actions.map((a) => a.op)).toEqual(["disable"]);
  expect(calls).toEqual(expected);
  if (agent === "pi") expect(readJson(piSettings()).packages).toEqual([]);
  expect(JSON.parse(state.keys[`native:superpowers:${agent}`]!).enabled).toBe(false);
  expect(applied.effects[0]).toMatchObject({ before: "enabled", after: agent === "claude" ? "disabled" : "absent" });
  expect(planNative(off(text), state, ENV).actions).toEqual([]);
});

it.each(["claude", "codex", "pi"] as const)("%s: a repo-only rule leaves the owned user-scope install as it is", async (agent) => {
  const { up, pin } = await upstream();
  const text = policyText(up.url, pin, { [agent]: "native" });
  const state = newState();
  await sync(parse(text), state, fakeRunner().run);
  const repoOnly = setReach(text, "source:superpowers", give(undefined, { agents: [agent], repos: ["github.com/o/app"] }));
  expect(planNative(parse(repoOnly), state, ENV).actions).toEqual([]);
});

it.each(["claude", "codex"] as const)("%s: on reinstalls an owned install that was switched off and then removed", async (agent) => {
  const { up, pin } = await upstream();
  const text = policyText(up.url, pin, { [agent]: "native" });
  const state = newState();
  await sync(parse(text), state, fakeRunner().run);
  await sync(off(text), state, fakeRunner().run);
  if (agent === "claude") claudeSet(OWN, null);
  const { run, calls } = fakeRunner();
  const { plan } = await sync(parse(text), state, run);
  expect(plan.actions.map((a) => a.op)).toEqual(["install"]);
  expect(calls).toEqual([[agent, "plugin", "marketplace", "add", sourceRoot("superpowers")], CLI[agent].install]);
  expect(JSON.parse(state.keys[`native:superpowers:${agent}`]!).enabled).toBe(true);
});

it("unowned install is left alone", async () => {
  const { up, pin } = await upstream();
  claudeSet(ORIGINAL, true);
  const state = newState();
  const { run, calls } = fakeRunner();
  const { plan, applied } = await sync(parse(policyText(up.url, pin, { claude: "native" }, { native: { claude: ORIGINAL } })), state, run);
  expect(calls).toEqual([]);
  expect(plan.needsYou.map((n) => n.reason_code)).toEqual(["native_unowned"]);
  expect(plan.needsYou[0]!.action).toContain(ORIGINAL);
  expect(applied.changed).toEqual([]);
  expect(state.keys).toEqual({});
});

it("claude: remove reinstalls the original when only project-scope records survive the adopt", async () => {
  const { up, pin } = await upstream();
  claudeSet(ORIGINAL, true);
  const project = { scope: "project", projectPath: "/work/repo" };
  const seeded = readJson(claudeInstalled());
  seeded.plugins[ORIGINAL].push(project);
  writeJson(claudeInstalled(), seeded);
  const likeRealCli = (base: Runner): Runner => async (cmd, args) => {
    const r = await base(cmd, args);
    if (cmd === "claude" && args[1] === "uninstall" && args[2] === ORIGINAL) {
      const inst = readJson(claudeInstalled());
      inst.plugins[ORIGINAL] = [project];
      writeJson(claudeInstalled(), inst);
    }
    return r;
  };
  const state = newState();
  await sync(parse(policyText(up.url, pin, { claude: "native" }, { native: { claude: ORIGINAL }, adopt: true })), state, likeRealCli(fakeRunner().run));
  const remove = fakeRunner();
  await sync(noSource(), state, likeRealCli(remove.run));
  expect(remove.calls.at(-1)).toEqual(["claude", "plugin", "install", ORIGINAL]);
  expect(readJson(claudeSettings()).enabledPlugins).toEqual({ [ORIGINAL]: true });
});

it("claude: adopt then remove restores the original", async () => {
  const { up, pin } = await upstream();
  claudeSet(ORIGINAL, true);
  const state = newState();
  const adopt = fakeRunner();
  const first = await sync(parse(policyText(up.url, pin, { claude: "native" }, { native: { claude: ORIGINAL }, adopt: true })), state, adopt.run);
  expect(first.plan.actions.map((a) => a.op)).toEqual(["adopt", "install"]);
  expect(adopt.calls).toEqual([
    ["claude", "plugin", "uninstall", ORIGINAL],
    ["claude", "plugin", "marketplace", "add", sourceRoot("superpowers")],
    CLI.claude.install,
  ]);
  expect(JSON.parse(state.keys["native-adopted:superpowers:claude"]!)).toMatchObject({ key: ORIGINAL, enabled: true });

  const remove = fakeRunner();
  const second = await sync(noSource(), state, remove.run);
  expect(second.plan.actions.map((a) => a.op)).toEqual(["remove", "restore"]);
  expect(remove.calls).toEqual([
    CLI.claude.uninstall,
    ["claude", "plugin", "marketplace", "remove", "agentcfg-superpowers"],
    ["claude", "plugin", "install", ORIGINAL],
  ]);
  expect(state.keys).toEqual({});
  expect(readJson(claudeSettings()).enabledPlugins).toEqual({ [ORIGINAL]: true });
});

it.each(["claude", "codex"] as const)("%s: removing a source whose marketplace is already gone counts as done", async (agent) => {
  const { up, pin } = await upstream();
  const state = newState();
  await sync(parse(policyText(up.url, pin, { [agent]: "native" })), state, fakeRunner().run);
  marketSet(agent, "agentcfg-superpowers", false);
  const remove = fakeRunner();
  const { applied } = await sync(noSource(), state, remove.run);
  expect(remove.calls).toEqual([CLI[agent].uninstall]);
  expect(applied.needsYou).toEqual([]);
  expect(state.keys).toEqual({});
  expect(planNative(noSource(), state, ENV).actions).toEqual([]);
});

it("pi: adopt then remove puts the original back at its index", async () => {
  const { up, pin } = await upstream();
  const original = ["npm:foo", PI_ORIGINAL, "npm:bar"];
  writeJson(piSettings(), { packages: original });
  const state = newState();
  await sync(parse(policyText(up.url, pin, { pi: "native" }, { native: { pi: PI_ORIGINAL }, adopt: true })), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(["npm:foo", pinTree("superpowers", pin), "npm:bar"]);
  expect(JSON.parse(state.keys["native-adopted:superpowers:pi"]!)).toMatchObject({ key: PI_ORIGINAL, enabled: true, index: 1 });

  await sync(noSource(), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(original);
  expect(state.keys).toEqual({});
});

it("pi: an adopted object entry keeps its other fields through adopt, a pin change and off/on", async () => {
  const { up, pin } = await upstream();
  const entry = { source: PI_ORIGINAL, extensions: [] };
  writeJson(piSettings(), { packages: ["npm:foo", entry] });
  const state = newState();
  const text = (p: string) => policyText(up.url, p, { pi: "native" }, { native: { pi: PI_ORIGINAL }, adopt: true });
  const policy = (p: string) => parse(text(p));
  await sync(policy(pin), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(["npm:foo", { source: pinTree("superpowers", pin), extensions: [] }]);

  const next = up.commit({ "skills/brainstorming/SKILL.md": "b2" });
  expect((await fetchSource("superpowers", up.url)).state).toBe("ok");
  await ensurePinTree("superpowers", next);
  await sync(policy(next), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(["npm:foo", { source: pinTree("superpowers", next), extensions: [] }]);

  await sync(off(text(next)), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(["npm:foo"]);
  await sync(policy(next), state, fakeRunner().run);
  expect(readJson(piSettings()).packages).toEqual(["npm:foo", { source: pinTree("superpowers", next), extensions: [] }]);
});

it.each(["claude", "pi"] as const)("%s: a pin change follows the new tree", async (agent) => {
  const { up, pin } = await upstream();
  const state = newState();
  if (agent === "pi") writeJson(piSettings(), { packages: ["npm:foo"] });
  await sync(parse(policyText(up.url, pin, { [agent]: "native" })), state, fakeRunner().run);
  if (agent === "pi") writeJson(piSettings(), { packages: [pinTree("superpowers", pin), "npm:foo"] });

  const next = up.commit({ "skills/brainstorming/SKILL.md": "b2" });
  expect((await fetchSource("superpowers", up.url)).state).toBe("ok");
  await ensurePinTree("superpowers", next);
  const { run, calls } = fakeRunner();
  const { plan } = await sync(parse(policyText(up.url, next, { [agent]: "native" })), state, run);
  expect(plan.actions.map((a) => a.op)).toEqual(["reinstall"]);
  if (agent === "claude") {
    expect(calls).toEqual([CLI.claude.uninstall, CLI.claude.install]);
    expect(readJson(join(sourceRoot("superpowers"), ".claude-plugin", "marketplace.json")).plugins[0].source).toBe(`./pins/${next}`);
  } else {
    expect(calls).toEqual([]);
    expect(readJson(piSettings()).packages).toEqual([pinTree("superpowers", next), "npm:foo"]);
  }
  expect(JSON.parse(state.keys[`native:superpowers:${agent}`]!).pin).toBe(next);
});

it.each([
  ["exit", "native_failed"],
  ["enoent", "native_cli_missing"],
] as const)("a failed install (%s) records nothing and is retried once", async (mode, code) => {
  const { up, pin } = await upstream();
  const policy = parse(policyText(up.url, pin, { claude: "native" }));
  const state = newState();
  const { run } = fakeRunner((args) => (args[2] === "install" ? mode : null));
  const { applied } = await sync(policy, state, run);
  expect(applied.needsYou.map((n) => [n.reason_code, n.agent])).toEqual([[code, "claude"]]);
  expect(applied.needsYou[0]!.action).toContain("Claude");
  expect(state.keys).toEqual({});
  expect(applied.changed).toEqual([]);
  expect(planNative(policy, state, ENV).actions.map((a) => a.op)).toEqual(["install"]);
});

it("a pinned tree without a plugin manifest cannot go native", async () => {
  const up = makeUpstream({ "skills/a/SKILL.md": "a" });
  const pin = up.head();
  await fetchSource("superpowers", up.url);
  await ensurePinTree("superpowers", pin);
  const plan = planNative(parse(policyText(up.url, pin, { claude: "native" })), newState(), ENV);
  expect(plan.actions).toEqual([]);
  expect(plan.needsYou.map((n) => n.reason_code)).toEqual(["native_unsupported"]);
});
