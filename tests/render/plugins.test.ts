import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activeAgents, loadRegistry } from "../../src/agents/registry.js";
import { checkoutAt } from "../../src/device.js";
import type { DeviceInventory, PluginEntry } from "../../src/inventory.js";
import type { NeedsYou, Unchanged } from "../../src/output.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { settleOverlays } from "../../src/overlay.js";
import { applyOverrides } from "../../src/render/overrides.js";
import type { RenderOutcome } from "../../src/render/outcome.js";
import { planPlugins } from "../../src/render/plugins.js";
import { loadState, saveState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
const REPO = "github.com/o/app";
let saved: Record<string, string | undefined>;
let home: string;
let repo: string;
let side: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  repo = join(home, "code/app");
  side = join(home, "code/app-side");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "git@github.com:o/app.git");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "worktree", "add", "-q", "-b", "side", side);
  write(join(home, ".pi/agent/trust.json"), JSON.stringify({ [join(home, "code")]: true }));
  write(join(home, ".codex/config.toml"), trustCodex());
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

const read = (path: string) => readFileSync(path, "utf8");
const trustCodex = (dir = repo) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`;

const plugin = (agent: PluginEntry["agent"], id: string, over: Partial<PluginEntry> = {}): PluginEntry => {
  const at = id.indexOf("@");
  return {
    agent, id, name: at > 0 ? id.slice(0, at) : id.replace(/^npm:/, ""), marketplace: at > 0 ? id.slice(at + 1) : null,
    scope: "user", projects: [], enabled: true, installPath: null, skills: [], mcp: [], ...over,
  };
};
const inventory = (plugins: PluginEntry[]): DeviceInventory => ({ device: "t", observedAt: "", plugins, external: {} });

const NOT_REPO = `repos = { except = [${JSON.stringify(REPO)}] }`;
const foo = (reach: string) => `[plugins]\nfoo = { ${reach} }\n`;
// On everywhere except for this agent, in REPO or, with no repo, everywhere.
const offFor = (agent: string, repo?: string) =>
  repo ? `on = [{ agents = { except = ["${agent}"] } }, { agents = ["${agent}"], ${NOT_REPO} }]` : `agents = { except = ["${agent}"] }`;

async function render(text: string, inv: DeviceInventory) {
  const { policy, errors } = parsePolicy(text, [], { superpowers: [] });
  expect(errors).toEqual([]);
  const registry = loadRegistry(policy);
  const agents = activeAgents(policy).filter((a) => registry[a]);
  const state = loadState();
  const out = { needsYou: [] as NeedsYou[], unchanged: [] as Unchanged[], outcomes: [] as RenderOutcome[] };
  for (const checkout of [null, await checkoutAt(repo)]) {
    const plan = await planPlugins({ policy, inventory: inv, registry, agents, state, checkout });
    const res = await applyOverrides(plan.actions, state);
    out.needsYou.push(...plan.needsYou, ...res.needsYou);
    out.unchanged.push(...plan.unchanged, ...res.unchanged);
    out.outcomes.push(...res.outcomes);
  }
  out.needsYou.push(...(await settleOverlays(state, () => true)).needsYou);
  saveState(state);
  return out;
}

interface Lever {
  agent: "claude" | "codex" | "pi";
  id: string;
  checkout: string;
  // the checkout value agentcfg wrote for id: false, true or undefined when absent
  inCheckout: (file: string) => boolean | undefined;
  user: string;
  userText: (on: boolean) => string;
  inUser: () => boolean | undefined;
  hand: (file: string) => void;
}

const jsonAt = (file: string) => (existsSync(file) ? (JSON.parse(read(file)) as Record<string, unknown>) : {});
const piEntry = (file: string, id: string) =>
  ((jsonAt(file).packages as unknown[] | undefined) ?? []).find((e) => (typeof e === "string" ? e : (e as { source: string }).source) === id);
const PI_OFF = { autoload: false, extensions: ["!**"], skills: ["!**"], prompts: ["!**"], themes: ["!**"] };
const PI_FILTERS = ["extensions", "skills", "prompts", "themes"];

const LEVERS: Lever[] = [
  {
    agent: "claude", id: "foo@m1", checkout: ".claude/settings.local.json",
    inCheckout: (f) => (jsonAt(f).enabledPlugins as Record<string, boolean> | undefined)?.["foo@m1"],
    user: ".claude/settings.json",
    userText: (on) => JSON.stringify({ enabledPlugins: { "foo@m1": on, "other@m1": true } }, null, 2),
    inUser: () => (jsonAt(join(home, ".claude/settings.json")).enabledPlugins as Record<string, boolean>)["foo@m1"],
    hand: (f) => write(f, JSON.stringify({ enabledPlugins: { "mine@m1": false } }, null, 2)),
  },
  {
    agent: "codex", id: "foo@m1", checkout: ".codex/config.toml",
    inCheckout: (f) => {
      const p = existsSync(f) ? (parseToml(read(f)).plugins as Record<string, { enabled?: boolean }> | undefined) : undefined;
      return p?.["foo@m1"]?.enabled;
    },
    user: ".codex/config.toml",
    userText: (on) => `${trustCodex()}\n[plugins."foo@m1"]\nenabled = ${on}\n\n[plugins."other@m1"]\nenabled = true\n`,
    inUser: () => (parseToml(read(join(home, ".codex/config.toml"))).plugins as Record<string, { enabled: boolean }>)["foo@m1"]!.enabled,
    hand: (f) => write(f, `model = "m"\n`),
  },
  {
    agent: "pi", id: "npm:foo", checkout: ".pi/settings.json",
    inCheckout: (f) => {
      const e = piEntry(f, "npm:foo");
      return e === undefined ? undefined : JSON.stringify(e) === JSON.stringify({ source: "npm:foo", ...PI_OFF }) ? false : true;
    },
    user: ".pi/agent/settings.json",
    userText: (on) => JSON.stringify({ packages: [on ? "npm:foo" : { source: "npm:foo", extensions: [], skills: [], prompts: [], themes: [] }, "npm:bar"] }, null, 2),
    inUser: () => {
      const e = piEntry(join(home, ".pi/agent/settings.json"), "npm:foo") as Record<string, unknown> | string;
      return typeof e === "string" || !PI_FILTERS.every((k) => Array.isArray(e[k]) && (e[k] as unknown[]).length === 0);
    },
    hand: (f) => write(f, JSON.stringify({ packages: ["npm:mine"] }, null, 2)),
  },
];

describe.each(LEVERS)("$agent plugin toggle", (lever) => {
  const inv = () => inventory([plugin(lever.agent, lever.id), plugin(lever.agent, lever.agent === "pi" ? "npm:bar" : "other@m1")]);
  const files = () => [join(repo, lever.checkout), join(side, lever.checkout)];

  it("a repo deny writes false in each worktree and revoke removes only its own entry", async () => {
    for (const f of files()) lever.hand(f);
    const before = files().map(read);
    const r = await render(foo(offFor(lever.agent, REPO)), inv());
    for (const f of files()) expect(lever.inCheckout(f)).toBe(false);
    expect(r.outcomes).toContainEqual(expect.objectContaining({ item: "plugin:foo", agent: lever.agent, scope: `repo:${REPO}`, before: "observed", after: "disabled", state: "applied" }));
    expect(read(join(repo, ".git/info/exclude"))).toContain(`/${lever.checkout}`);
    await render("", inv());
    expect(files().map(read)).toEqual(before);
  });

  it("a user-scope deny records the prior value and revoke restores it only while the value is what it wrote", async () => {
    const user = join(home, lever.user);
    write(user, lever.userText(true));
    const original = read(user);
    const deny = foo(offFor(lever.agent));
    await render(deny, inv());
    expect(lever.inUser()).toBe(false);
    expect(JSON.parse(loadState().keys[`pluginprior:${lever.agent}:${lever.id}`]!)).toMatchObject({ value: true, wrote: false });
    expect(lever.inCheckout(join(repo, lever.checkout))).toBeUndefined();
    await render("", inv());
    expect(read(user)).toBe(original);

    await render(deny, inv());
    write(user, lever.userText(true));
    const r = await render("", inv());
    expect(lever.inUser()).toBe(true);
    expect(r.unchanged.some((u) => u.items.includes("plugin:foo"))).toBe(true);
    expect(loadState().keys[`pluginprior:${lever.agent}:${lever.id}`]).toBeUndefined();
  });
});

const flagged = (wt: string, rel: string) => git(wt, "ls-files", "-v", "--", rel).startsWith("S ");

it("a tracked checkout file is edited under skip-worktree in its worktree and written plainly in the other", async () => {
  const tracked = join(repo, ".claude/settings.local.json");
  write(tracked, "{}\n");
  git(repo, "add", "-f", ".claude/settings.local.json");
  git(repo, "commit", "-q", "-m", "track");
  const r = await render(foo(offFor("claude", REPO)), inventory([plugin("claude", "foo@m1")]));
  expect(r.needsYou).toEqual([]);
  expect(jsonAt(tracked)).toEqual({ enabledPlugins: { "foo@m1": false } });
  expect(flagged(repo, ".claude/settings.local.json")).toBe(true);
  expect(jsonAt(join(side, ".claude/settings.local.json"))).toEqual({ enabledPlugins: { "foo@m1": false } });
});

it("a deny turns a repo's own Codex plugin table off in place, and release restores the file byte for byte", async () => {
  const rel = ".codex/config.toml";
  const team = `model = "m"\n\n[plugins."foo@m1"]\nenabled = true\n`;
  write(join(repo, rel), team);
  git(repo, "add", "-f", rel);
  git(repo, "commit", "-q", "-m", "team codex");
  const inv = inventory([plugin("codex", "foo@m1", { scope: "project", projects: [repo] })]);
  const r = await render(foo(offFor("codex", REPO)), inv);
  expect(r.needsYou).toEqual([]);
  expect(read(join(repo, rel))).toBe(`model = "m"\n\n[plugins."foo@m1"]\nenabled = false\n`);
  expect(flagged(repo, rel)).toBe(true);
  await render("", inv);
  expect(read(join(repo, rel))).toBe(team);
  expect(flagged(repo, rel)).toBe(false);
});

it("a plugin gone from this device clears its checkout entries and does not restore the user value", async () => {
  const user = join(home, ".claude/settings.json");
  write(user, JSON.stringify({ enabledPlugins: { "foo@m1": false } }, null, 2));
  const text = foo(`agents = ["claude"], ${NOT_REPO}`);
  await render(text, inventory([plugin("claude", "foo@m1")]));
  expect(jsonAt(user).enabledPlugins).toEqual({ "foo@m1": true });
  expect(jsonAt(join(repo, ".claude/settings.local.json")).enabledPlugins).toEqual({ "foo@m1": false });

  const r = await render(text, inventory([]));
  expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(false);
  expect(existsSync(join(side, ".claude/settings.local.json"))).toBe(false);
  expect(jsonAt(user).enabledPlugins).toEqual({ "foo@m1": true });
  expect(r.unchanged).toContainEqual(expect.objectContaining({ reason_code: "not_installed_here", items: ["plugin:foo"] }));
  expect(Object.keys(loadState().keys).filter((k) => k.startsWith("pluginprior:") || k.startsWith("override:"))).toEqual([]);
});

it("a repo deny of a native source turns off the source's own install in that repo only", async () => {
  const text = `[sources.superpowers]\nrepo = "https://example.com/superpowers.git"\npin = "${"a".repeat(40)}"\nmodes = { claude = "native" }\n` +
    `agents = ["claude"]\n${NOT_REPO}\n`;
  const inv = inventory([
    plugin("claude", "superpowers@agentcfg-superpowers"),
    plugin("claude", "leftover@agentcfg-gone"),
  ]);
  const r = await render(text, inv);
  for (const wt of [repo, side]) {
    expect(jsonAt(join(wt, ".claude/settings.local.json"))).toEqual({ enabledPlugins: { "superpowers@agentcfg-superpowers": false } });
  }
  expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
  expect(r.needsYou).toEqual([]);
});

it.each([
  {
    name: "an agent without a lever",
    text: `[agents.cursor]\nextends = "generic"\n` + foo(offFor("cursor", REPO)),
    plugins: [plugin("claude", "foo@m1")],
    need: { reason_code: "cannot_enforce", agent: "cursor" },
  },
  {
    name: "a Pi repo give for a package off at user scope",
    text: foo(`agents = ["pi"], repos = [${JSON.stringify(REPO)}]`),
    plugins: [plugin("pi", "npm:foo", { enabled: false })],
    need: { reason_code: "cannot_enforce", agent: "pi", scope: `repo:${REPO}` },
  },
  {
    name: "an untrusted Codex project",
    text: foo(offFor("codex", REPO)),
    plugins: [plugin("codex", "foo@m1")],
    untrusted: true,
    need: { reason_code: "codex_untrusted", agent: "codex", scope: `repo:${REPO}` },
  },
  {
    name: "a name two marketplaces give one agent here",
    text: foo(offFor("claude", REPO)),
    plugins: [plugin("claude", "foo@m1"), plugin("claude", "foo@m2")],
    need: { reason_code: "ambiguous_plugin", agent: "claude" },
  },
])("$name goes under Needs you", async ({ text, plugins, need, untrusted }) => {
  if (untrusted) write(join(home, ".codex/config.toml"), "");
  const r = await render(text, inventory(plugins));
  const hit = r.needsYou.find((n) => n.reason_code === need.reason_code);
  expect(hit).toMatchObject(need);
  expect(hit!.action).toMatch(/(^|[\s(,])plugin:foo(?=$|[\s.,;:)])/);
  if (need.reason_code !== "codex_untrusted") expect(r.outcomes.filter((o) => o.agent === need.agent)).toEqual([]);
  else expect(parseToml(read(join(repo, ".codex/config.toml")))).toMatchObject({ plugins: { "foo@m1": { enabled: false } } });
});

it("a plugin entry that does not name an agent without a lever is not refused for it", async () => {
  const text = `[agents.cursor]\nextends = "generic"\n` + foo(NOT_REPO);
  const r = await render(text, inventory([plugin("claude", "foo@m1")]));
  expect(r.needsYou).toEqual([]);
  expect(jsonAt(join(repo, ".claude/settings.local.json"))).toEqual({ enabledPlugins: { "foo@m1": false } });
});
