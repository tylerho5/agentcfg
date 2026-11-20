import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkoutAt, discoverCheckouts, type Checkout, type Device } from "../../src/device.js";
import type { Runner } from "../../src/exec.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective } from "../../src/policy/resolve.js";
import type { Policy } from "../../src/policy/types.js";
import { applyLinks, planLinks } from "../../src/render/links.js";
import { applyMcp, planMcp } from "../../src/render/mcp.js";
import { applyOverrides, planOverrides, planUserOverrides } from "../../src/render/overrides.js";
import { loadState } from "../../src/state.js";
import { git, tempDir } from "../helpers/git.js";

// The renderer's contract: whatever `explain` resolves visible for an (agent, checkout) is what the agent,
// reading its own native files, actually loads there. Each case renders a policy into a scratch HOME with two
// repositories, reads the native files back and compares. A mismatch is allowed only when the run reported it.

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let home: string;
let lib: string;
let a: string;
let b: string;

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
  b = checkout("code/b", "git@github.com:o/b.git");
  for (const name of ["x", "y"]) write(join(lib, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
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

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const device = (): Device => ({ device: "t", repo: lib, searchRoots: [join(home, "code")], linkKind: "symlink" });
const claudeUser = () => join(home, ".claude.json");
const piUser = () => join(home, ".pi/agent/mcp-adapter.json");
const codexUser = () => join(home, ".codex/config.toml");

// Codex reads its project config only in trusted projects.
function trust(dir: string) {
  const current = existsSync(codexUser()) ? readFileSync(codexUser(), "utf8") : "";
  write(codexUser(), `${current}[projects."${dir}"]\ntrust_level = "trusted"\n`);
}

const fakeClaude: Runner = async (cmd, args, opts = {}) => {
  expect(cmd).toBe("claude");
  const doc = existsSync(claudeUser()) ? json(claudeUser()) : {};
  const [, verb, , scope] = args;
  const table = scope === "user" ? (doc.mcpServers ??= {}) : (((doc.projects ??= {})[opts.cwd!] ??= {}).mcpServers ??= {});
  if (verb === "add-json") {
    if (args[4]! in table) return { status: 1, stdout: "", stderr: "already exists" };
    table[args[4]!] = JSON.parse(args[5]!);
  } else delete table[args[4]!];
  writeFileSync(claudeUser(), JSON.stringify(doc, null, 2));
  return { status: 0, stdout: "", stderr: "" };
};

const DEFS = `[mcp.ctx]
command = "npx"
args    = ["-y", "ctx"]
[targets]
everywhere = { repos = "*" }
a-only     = { repos = "github.com/o/a" }
`;

interface Rendered {
  policy: Policy;
  changed: { operation: string; item: string; summary: string }[];
  needsYou: { reason_code: string; action: string }[];
  untouched: { items: string[]; reason_code: string }[];
  outcomes: { item: string; agent: string; scope: string; before: string; after: string; state: string; file?: string }[];
}

async function render(text: string, scope: string = "all"): Promise<Rendered> {
  const { policy, errors } = parsePolicy(text, readdirSync(lib));
  expect(errors).toEqual([]);
  const state = loadState();
  const out: Rendered = { policy, changed: [], needsYou: [], untouched: [], outcomes: [] };
  const links = await planLinks(policy, device(), scope, state);
  const linkRes = await applyLinks(links.actions, state);
  out.changed.push(...linkRes.changed);
  out.needsYou.push(...links.needsYou, ...linkRes.needsYou);
  out.untouched.push(...links.unchanged, ...linkRes.unchanged);
  out.outcomes.push(...linkRes.outcomes);
  const userRes = await applyOverrides(planUserOverrides(policy, state), state);
  out.changed.push(...userRes.changed);
  out.needsYou.push(...userRes.needsYou);
  out.outcomes.push(...userRes.outcomes);
  const checkouts = scope === "all" ? await discoverCheckouts(device()) : [await checkoutAt(scope)];
  for (const co of checkouts) {
    const ov = await planOverrides(policy, device(), co, state);
    const ovRes = await applyOverrides(ov.actions, state);
    out.changed.push(...ovRes.changed);
    out.needsYou.push(...ov.needsYou, ...ovRes.needsYou);
    out.untouched.push(...ov.unchanged, ...ovRes.unchanged);
    out.outcomes.push(...ovRes.outcomes);
  }
  const mcp = await planMcp(policy, device(), scope, state, { getSecret: async () => null });
  const mcpRes = await applyMcp(mcp.actions, state, { run: fakeClaude });
  out.changed.push(...mcpRes.changed);
  out.needsYou.push(...mcp.needsYou, ...mcpRes.needsYou);
  out.untouched.push(...mcp.unchanged, ...mcpRes.unchanged);
  out.outcomes.push(...mcpRes.outcomes);
  return out;
}

const folderSkills = (root: string): string[] => {
  try {
    return readdirSync(root).filter((n) => existsSync(join(root, n, "SKILL.md")));
  } catch {
    return [];
  }
};

// The skill folders an agent would load in one checkout, after its own hide levers. Claude's skillOverrides
// merges per name from user to checkout settings and disables the name for the whole checkout; Pi's "!folder"
// and Codex's [[skills.config]] path entries disable only the repo copy, so the personal copy still wins.
function nativeSkills(agent: string, wt: string): Set<string> {
  const user = new Set<string>();
  const project = new Set<string>();
  const add = (into: Set<string>, names: string[]) => names.forEach((n) => into.add(n));
  if (agent === "claude") {
    add(user, folderSkills(join(home, ".claude/skills")));
    add(project, folderSkills(join(wt, ".claude/skills")));
    const over: Record<string, string> = {};
    for (const f of [join(home, ".claude/settings.json"), join(wt, ".claude/settings.local.json")]) {
      if (existsSync(f)) Object.assign(over, json(f).skillOverrides ?? {});
    }
    for (const [n, v] of Object.entries(over)) if (v === "off") { user.delete(n); project.delete(n); }
    return new Set([...user, ...project]);
  }
  if (agent === "pi") {
    add(user, folderSkills(join(home, ".agents/skills")));
    add(user, folderSkills(join(home, ".pi/agent/skills")));
    add(project, folderSkills(join(wt, ".agents/skills")));
    add(project, folderSkills(join(wt, ".pi/skills")));
    const settings = join(wt, ".pi/settings.json");
    if (existsSync(settings)) {
      const filter: unknown = json(settings).skills;
      if (Array.isArray(filter)) for (const e of filter) if (typeof e === "string" && e.startsWith("!")) project.delete(e.slice(1));
    }
    return new Set([...user, ...project]);
  }
  if (agent === "codex") {
    add(user, folderSkills(join(home, ".agents/skills")));
    add(user, folderSkills(join(home, ".codex/skills")));
    add(project, folderSkills(join(wt, ".agents/skills")));
    if (existsSync(codexUser())) {
      const t = parse(readFileSync(codexUser(), "utf8")) as { skills?: { config?: { path?: string; enabled?: boolean }[] } };
      for (const c of t.skills?.config ?? []) {
        const root = join(wt, ".agents/skills");
        if (c.enabled === false && typeof c.path === "string" && c.path.startsWith(`${root}/`)) {
          project.delete(c.path.slice(root.length + 1).split("/")[0]!);
        }
      }
    }
    return new Set([...user, ...project]);
  }
  return new Set();
}

function nativeMcp(agent: string, co: Checkout): Set<string> {
  const out = new Set<string>();
  if (agent === "claude") {
    if (!existsSync(claudeUser())) return out;
    const doc = json(claudeUser());
    for (const n of Object.keys(doc.mcpServers ?? {})) out.add(n);
    const project = doc.projects?.[realpathSync(co.path)] ?? doc.projects?.[co.path];
    for (const n of Object.keys(project?.mcpServers ?? {})) out.add(n);
    return out;
  }
  if (agent === "pi") {
    if (existsSync(piUser())) for (const n of Object.keys(json(piUser()).mcpServers ?? {})) out.add(n);
    const file = join(co.worktrees[0]!, ".pi/mcp-adapter.json");
    if (existsSync(file)) {
      for (const [n, v] of Object.entries(json(file).mcpServers ?? {})) {
        const stub = typeof v === "object" && v !== null && Object.keys(v as object).length === 1 && (v as { disabled?: boolean }).disabled === true;
        if (stub) out.delete(n);
        else out.add(n);
      }
    }
    return out;
  }
  if (agent === "codex") {
    if (!existsSync(codexUser())) return out;
    const t = parse(readFileSync(codexUser(), "utf8")) as { mcp_servers?: Record<string, { enabled?: boolean }> };
    for (const [n, def] of Object.entries(t.mcp_servers ?? {})) if (def?.enabled !== false) out.add(n);
    const project = join(co.path, ".codex/config.toml");
    if (existsSync(project)) {
      const p = parse(readFileSync(project, "utf8")) as { mcp_servers?: Record<string, { enabled?: boolean }> };
      for (const [n, def] of Object.entries(p.mcp_servers ?? {})) {
        if (def?.enabled === false) out.delete(n);
        else out.add(n);
      }
    }
    return out;
  }
  return out;
}

// Every (agent, checkout) pair whose native visibility differs from the resolved one.
async function mismatches(policy: Policy, checkouts: Checkout[]) {
  const out: string[] = [];
  for (const co of checkouts) {
    for (const agent of ["claude", "pi", "codex"]) {
      const want = effective(policy, agent, co.identity);
      const skills = nativeSkills(agent, co.worktrees[0]!);
      const mcp = nativeMcp(agent, co);
      for (const s of want.skills) if (!skills.has(s)) out.push(`${agent} ${co.identity}: skill:${s} resolved visible, native absent`);
      for (const s of skills) if (!want.skills.includes(s)) out.push(`${agent} ${co.identity}: skill:${s} native visible, resolved absent`);
      for (const m of want.mcp) if (!mcp.has(m)) out.push(`${agent} ${co.identity}: mcp:${m} resolved visible, native absent`);
      for (const m of mcp) if (!want.mcp.includes(m)) out.push(`${agent} ${co.identity}: mcp:${m} native visible, resolved absent`);
    }
  }
  return out;
}

// A mismatch is acceptable only when the run said something about that item: a needs-you naming a missing
// lever, or an unchanged note about a path agentcfg is not allowed to touch.
const REPORTED = new Set([
  "tracked_path", "tracked_config", "tracked_check_failed", "tracked_settings", "cannot_enforce", "no_local_lever",
  "pi_untrusted", "codex_untrusted", "skill_missing", "dependency_missing", "no_agent_root",
  "personal_copy_unreachable", "policy_invalid",
]);

function unreported(view: Rendered, found: string[]): string[] {
  const said = [
    ...view.needsYou.filter((n) => REPORTED.has(n.reason_code)).map((n) => n.action),
    ...view.untouched.filter((u) => REPORTED.has(u.reason_code)).flatMap((u) => u.items),
  ].join("\n");
  const word = (n: string) => new RegExp(`(^|[^\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w-])`);
  return found.filter((line) => {
    const name = /(?:skill|mcp):([^\s:]+)/.exec(line)?.[1];
    if (!name) return true;
    return !(said.includes(`skill:${name}`) || said.includes(`mcp:${name}`) || word(name).test(said));
  });
}

function snapshot(roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) out[p] = `link:${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else out[p] = readFileSync(p, "utf8");
    }
  };
  for (const root of roots) walk(root);
  return out;
}

const GIVE = `${DEFS}[[rule]]\ngive = ["skill:x", "mcp:ctx"]\nto = "everywhere"\n`;

describe("resolved visibility matches the native files", () => {
  const scenarios: Record<string, string> = {
    everywhere: GIVE,
    "deny in a checkout": `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`,
    "only one checkout": `${GIVE}[[rule]]\nonly = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`,
    "deny for one agent in a checkout": `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = { agents = ["pi"], repos = "github.com/o/a" }\n`,
    "deny for one agent everywhere": `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = { agents = ["codex"] }\n`,
    "only one agent": `${GIVE}[[rule]]\nonly = ["skill:x", "mcp:ctx"]\nto = { agents = ["pi"] }\n`,
    retired: `${DEFS}[skills]\nx = { lifecycle = "retired" }\n[[rule]]\ngive = ["skill:x", "mcp:ctx"]\nto = "everywhere"\n`,
    manual: `${DEFS}[skills]\nx = { invocation = "manual" }\n[[rule]]\ngive = ["skill:x", "mcp:ctx"]\nto = "everywhere"\n`,
  };
  for (const [name, text] of Object.entries(scenarios)) {
    it(name, async () => {
      trust(a);
      trust(b);
      const view = await render(text);
      expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
      const again = await render(text);
      expect(again.changed).toEqual([]);
      // A missing manual marker and a repo exclusion Claude cannot enforce are standing conditions, reported every run.
      expect(again.needsYou.filter((n) => !["manual_marker_missing", "cannot_enforce"].includes(n.reason_code))).toEqual([]);
    });
  }

  for (const subset of [["claude"], ["pi", "codex"], ["claude", "pi", "codex"]]) {
    it(`deny ${subset.join("+")} in one checkout`, async () => {
      trust(a);
      trust(b);
      const agents = subset.map((x) => `"${x}"`).join(", ");
      const text = `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = { agents = [${agents}], repos = "github.com/o/a" }\n`;
      const view = await render(text);
      expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
      expect((await render(text)).changed).toEqual([]);
    });
  }

  it("keeps the personal copy when the repo commits its own", async () => {
    trust(a);
    trust(b);
    write(join(b, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(b, ".claude/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    const view = await render(GIVE);
    expect(view.needsYou).toEqual([]);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("hides a committed repo copy in the checkout that denies it", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(a, ".claude/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    git(a, "add", ".agents/skills/x", ".claude/skills/x");
    git(a, "commit", "-q", "-m", "team skill");
    const view = await render(`${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`);
    for (const agent of ["claude", "pi", "codex"]) expect(nativeSkills(agent, a).has("x")).toBe(false);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("inherits the checkout's placement in a linked worktree", async () => {
    trust(a);
    trust(b);
    git(a, "worktree", "add", "-q", "-b", "wt", join(home, "wt-a"));
    const text = `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`;
    const view = await render(text);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("keeps global placement and other checkouts alone during a --here sync", async () => {
    trust(a);
    trust(b);
    await render(GIVE);
    const others = () => snapshot([b]);
    const before = others();
    const deny = `${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`;
    await render(deny, a);

    // User placement is global and a partial sync never demotes or unlinks it (R51).
    expect(readlinkSync(join(home, ".claude/skills/x"))).toBe(join(lib, "x"));
    expect(others()).toEqual(before);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(nativeMcp("pi", await checkoutAt(b)).has("ctx")).toBe(true);

    // Per-checkout MCP hides and Claude's skill lever are repo-scope writes, so --here enforces those.
    expect(nativeMcp("pi", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(nativeMcp("codex", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    // Pi and Codex skills have no lever here, so their deny waits for a full sync (R51's recorded cost).
    expect(nativeSkills("pi", a).has("x")).toBe(true);

    const full = await render(deny);
    expect(unreported(full, await mismatches(full.policy, await discoverCheckouts(device())))).toEqual([]);
    expect(nativeSkills("pi", a).has("x")).toBe(false);
    expect(nativeSkills("codex", a).has("x")).toBe(false);
  });

  it("reports an untrusted Pi project instead of claiming a hide", async () => {
    trust(a);
    trust(b);
    write(join(home, ".pi/agent/trust.json"), JSON.stringify({}));
    const { needsYou } = await render(`${GIVE}[[rule]]\ndeny = ["skill:x", "mcp:ctx"]\nto = "a-only"\n`);
    expect(needsYou.map((n) => n.reason_code)).toContain("pi_untrusted");
  });

  it("releases a link the repository starts tracking, and says so", async () => {
    trust(a);
    trust(b);
    const onlyA = `${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "a-only"\n`;
    await render(onlyA);
    git(a, "add", "-f", ".agents/skills/x");
    git(a, "commit", "-q", "-m", "track the link");
    const view = await render(`${onlyA}[[rule]]\ndeny = ["skill:x"]\nto = "a-only"\n`);
    expect(view.untouched.map((u) => u.reason_code)).toContain("tracked_path");
    expect(existsSync(join(a, ".agents/skills/x"))).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("reports a denied repo copy whose filter file is tracked", async () => {
    trust(a);
    trust(b);
    write(join(a, ".agents/skills/x/SKILL.md"), "---\nname: x\n---\nrepo copy\n");
    write(join(a, ".pi/settings.json"), "{}\n");
    git(a, "add", "-f", ".agents/skills/x/SKILL.md", ".pi/settings.json");
    git(a, "commit", "-q", "-m", "tracked settings");
    const view = await render(`${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "everywhere"\n[[rule]]\ndeny = ["skill:x"]\nto = "a-only"\n`);
    expect(view.needsYou.map((n) => n.reason_code)).toContain("no_local_lever");
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("keeps a demoted checkout link when a --here sync runs in that checkout", async () => {
    trust(a);
    trust(b);
    const text = `${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "everywhere"\n[[rule]]\ndeny = ["skill:x"]\nto = { agents = ["pi"], repos = "github.com/o/a" }\n`;
    await render(text);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    const view = await render(text, b);
    expect(view.changed.filter((c) => c.operation === "unlink")).toEqual([]);
    expect(nativeSkills("pi", b).has("x")).toBe(true);
    expect(nativeSkills("codex", b).has("x")).toBe(true);
  });

  it("keeps reporting a released tracked copy the rules exclude", async () => {
    trust(a);
    trust(b);
    const onlyA = `${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "a-only"\n`;
    await render(onlyA);
    git(a, "add", "-f", ".agents/skills/x");
    git(a, "commit", "-q", "-m", "track the link");
    await render(onlyA);
    const view = await render(`${onlyA}[[rule]]\ndeny = ["skill:x"]\nto = "a-only"\n`);
    expect(nativeSkills("pi", a).has("x")).toBe(true);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("reports a stale hide in a tracked settings file", async () => {
    trust(a);
    trust(b);
    const deny = `${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "everywhere"\n[[rule]]\ndeny = ["skill:x"]\nto = "a-only"\n`;
    await render(deny);
    git(a, "add", "-f", ".claude/settings.local.json");
    git(a, "commit", "-q", "-m", "track the override");
    const view = await render(`${DEFS}[[rule]]\ngive = ["skill:x"]\nto = "everywhere"\n`);
    expect(nativeSkills("claude", a).has("x")).toBe(false);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);
  });

  it("reports a checkout that replaces the off stub with its own definition", async () => {
    trust(a);
    trust(b);
    const text = `${DEFS}[[rule]]\ngive = ["mcp:ctx"]\nto = "everywhere"\n[[rule]]\ndeny = ["mcp:ctx"]\nto = "a-only"\n`;
    await render(text);
    expect(json(join(a, ".pi/mcp-adapter.json")).mcpServers.ctx).toEqual({ disabled: true });
    write(join(a, ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { ctx: { command: "hand" } } }));
    const view = await render(text);
    expect(view.needsYou.map((n) => n.reason_code)).toContain("cannot_enforce");
    expect(json(join(a, ".pi/mcp-adapter.json")).mcpServers.ctx).toEqual({ command: "hand" });
  });

  it("reports a checkout that defines the hidden server itself", async () => {
    trust(a);
    trust(b);
    write(join(a, ".pi/mcp-adapter.json"), JSON.stringify({ mcpServers: { ctx: { command: "hand" } } }));
    const view = await render(`${DEFS}[[rule]]\ngive = ["mcp:ctx"]\nto = "everywhere"\n[[rule]]\ndeny = ["mcp:ctx"]\nto = "a-only"\n`);
    // Pi's adapter file defines ctx itself, so the off stub would do nothing: no hide is claimed for it.
    expect(view.outcomes.filter((o) => o.item === "mcp:ctx" && o.after === "disabled").map((o) => o.agent)).toEqual(["codex"]);
    expect(view.needsYou.map((n) => n.reason_code)).toContain("cannot_enforce");
    expect(view.needsYou.find((n) => n.reason_code === "cannot_enforce")?.action).toContain("mcp:ctx");
    expect(nativeMcp("pi", await checkoutAt(a)).has("ctx")).toBe(true);
    expect(nativeMcp("codex", await checkoutAt(a)).has("ctx")).toBe(false);
    expect(unreported(view, await mismatches(view.policy, await discoverCheckouts(device())))).toEqual([]);

    // The same checkout replacing the stub agentcfg wrote with its own definition keeps the report.
    const again = await render(`${DEFS}[[rule]]\ngive = ["mcp:ctx"]\nto = "everywhere"\n[[rule]]\ndeny = ["mcp:ctx"]\nto = "a-only"\n`);
    expect(again.needsYou.map((n) => n.reason_code)).toContain("cannot_enforce");
    expect(nativeMcp("pi", await checkoutAt(a)).has("ctx")).toBe(true);
  });
});
