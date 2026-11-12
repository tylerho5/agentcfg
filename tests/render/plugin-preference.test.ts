import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverCheckouts, type Device } from "../../src/device.js";
import { renderText } from "../../src/output.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyOverrides, planOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let a: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  for (const k of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  lib = join(home, "lib");
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent/trust.json"), JSON.stringify({ [home]: true }));
  a = checkout("code/a", "git@github.com:o/a.git");
  write(join(lib, "executing-plans", "SKILL.md"), "---\nname: executing-plans\n---\n");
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

function checkout(rel: string, origin: string): string {
  const dir = join(home, rel);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", origin);
  return dir;
}

const json = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const settings = () => join(a, ".claude/settings.local.json");

// A repo-scope view of what Claude would load for a skill name, after its own override lever.
function claudeSees(name: string): boolean {
  const local = settings();
  const off = existsSync(local) ? ((json(local).skillOverrides ?? {}) as Record<string, string>)[name] : undefined;
  const linked = existsSync(join(home, ".claude/skills", name)) || existsSync(join(a, ".claude/skills", name));
  return linked && off !== "off";
}

interface Rendered {
  changed: { operation: string; item: string; summary: string }[];
  needsYou: { reason_code: string; action: string }[];
}

async function render(text: string): Promise<Rendered> {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const changed: Rendered["changed"] = [];
  const needsYou: Rendered["needsYou"] = [];
  const links = await planLinks(policy, device(), "all", state);
  const linkRes = await applyLinks(links.actions, state);
  changed.push(...linkRes.changed);
  needsYou.push(...links.needsYou, ...linkRes.needsYou);
  for (const co of await discoverCheckouts(device())) {
    const ov = await planOverrides(policy, device(), co, state);
    const ovRes = await applyOverrides(ov.actions, state);
    changed.push(...ovRes.changed);
    needsYou.push(...ov.needsYou, ...ovRes.needsYou);
  }
  return { changed, needsYou };
}

const TARGETS = `[targets]\neverywhere = { repos = "*" }\n`;
const GIVE = `${TARGETS}[[rule]]\ngive = ["skill:executing-plans"]\nto = "everywhere"\n`;
const PLUGIN = `[external."plugin:org-skills"]\nowner = "Org"\nagents = ["claude"]\nprovides = ["skill:org-skills:executing-plans"]\ncontrol = "none"\n`;
const inventory = (text: string) => write(join(lib, "devices/t.toml"), text);

describe("use_plugin renders a plugin preference only where a plugin provides the item", () => {
  it("keeps the personal copy when no plugin entry provides the item, and says so", async () => {
    const { policy, errors } = parsePolicy(`${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`, readdirSync(lib));
    expect(errors).toEqual([]);
    expect(policy.rules.some((r) => r.verb === "use_plugin")).toBe(true);

    const { needsYou } = await render(`${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`);
    expect(needsYou.map((n) => n.reason_code)).toContain("dependency_missing");
    expect(needsYou.find((n) => n.reason_code === "dependency_missing")?.action).toContain("skill:executing-plans");
    // Nothing replaces the copy, so the personal copy must stay visible.
    expect(claudeSees("executing-plans")).toBe(true);
  });

  it("prints the missing-plugin sentence once across checkouts", async () => {
    checkout("code/b", "git@github.com:o/b.git");
    const { needsYou } = await render(`${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`);
    expect(needsYou.filter((n) => n.reason_code === "dependency_missing")).toHaveLength(2);
    const text = renderText({ status: "applied", changed: [], effect: [], unchanged: [], needsYou, next: [] });
    expect(text.split("no [external] plugin entry provides it").length - 1).toBe(1);
  });

  it("prefers the plugin copy once an entry provides it", async () => {
    inventory(PLUGIN);
    const text = `${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`;
    const { needsYou } = await render(text);
    expect(needsYou).toEqual([]);
    expect((json(settings()).skillOverrides ?? {}) as Record<string, string>).toEqual({ "executing-plans": "off" });
    expect(claudeSees("executing-plans")).toBe(false);
  });

  it("restores the personal copy when the plugin entry stops providing it", async () => {
    inventory(PLUGIN);
    await render(`${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`);
    expect(claudeSees("executing-plans")).toBe(false);
    inventory("");
    const { needsYou } = await render(`${GIVE}[[rule]]\nuse_plugin = ["skill:executing-plans"]\nto = "everywhere"\n`);
    expect(needsYou.map((n) => n.reason_code)).toContain("dependency_missing");
    expect(claudeSees("executing-plans")).toBe(true);
  });

  it("disables the personal copy, not the plugin copy, for a qualified plugin item", async () => {
    inventory(PLUGIN);
    const text = `${GIVE}[[rule]]\nuse_plugin = ["skill:org-skills:executing-plans"]\nto = "everywhere"\n`;
    await render(text);
    expect((json(settings()).skillOverrides ?? {}) as Record<string, string>).toEqual({ "executing-plans": "off" });
  });
});
