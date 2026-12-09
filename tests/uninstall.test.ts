import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { installDevice, type InstallDeps } from "../src/install.js";
import { loadState } from "../src/state.js";
import { git } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv, type InstallFixture } from "./helpers/install.js";
import { makeUpstream } from "./helpers/upstream.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

const POLICY = `[skills]
pr = {}

[mcp.demo]
command = "demo-mcp"
env     = ["DEMO_TOKEN"]
agents  = ["codex"]

[agents.codex.mcp]
ignore = ["mine"]
`;
const SETTINGS = `{\n  "theme": "dark"\n}\n`;
const LEGACY_HOOK = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: '"/opt/n/node" "/opt/enplace/dist/cli.js" hook claude' }] }] } };

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

interface World extends InstallFixture {
  app: string;
  at: (rel: string) => string;
}

// A device with every trigger on, a library skill and a codex server it owns, an unowned skill and server beside them,
// a tracked file it edits as an overlay, and an agent hook an earlier build wrote.
async function installed(): Promise<World> {
  const f = installFixture(POLICY);
  const deps: InstallDeps = { ...f.deps, getSecret: async () => "value" };
  f.deps = deps;
  const at = (rel: string) => join(f.home, rel);
  write(at(".codex/config.toml"), `[mcp_servers.mine]\ncommand = "mine"\n`);
  write(at(".claude/skills/mine/SKILL.md"), "---\nname: mine\ndescription: mine\n---\n");
  write(at(".pi/agent/trust.json"), "{}");
  const up = makeUpstream({ ".agents/skills/pr/SKILL.md": "---\nname: pr\n---\nteam\n", ".pi/settings.json": SETTINGS });
  const app = at("code/app");
  git(f.home, "clone", "-q", up.bare, app);
  git(app, "config", "remote.origin.url", "git@github.com:o/app.git");
  git(app, "config", `url.${up.url}.insteadOf`, "git@github.com:o/app.git");
  write(at(".pi/agent/trust.json"), JSON.stringify({ [app]: true }));

  const r = await installDevice({ repoUrl: f.bare, triggers: { timer: true, watch: true, gitHooks: true, serve: true } }, f.deps);
  expect(r.status).not.toBe("refused");
  write(at(".claude/settings.json"), JSON.stringify(LEGACY_HOOK, null, 2));
  return { ...f, app, at };
}

const plist = (w: World, name: string) => w.at(`Library/LaunchAgents/com.enplace.${name}.plist`);
const hook = (w: World) => w.at("code/proj/.git/hooks/post-checkout");
const link = (w: World) => w.at(".claude/skills/pr");
const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};
const codex = (w: World) => readFileSync(w.at(".codex/config.toml"), "utf8");

// Every file under the device's home, so a plan can be shown to have written nothing.
function snapshot(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) snapshot(p, out);
    else if (e.isFile()) out[p] = readFileSync(p, "utf8");
    else out[p] = "link";
  }
  return out;
}

const uninstall = (w: World, ...flags: string[]) => run(["uninstall", ...flags, "--json"], w.deps);
const parse = (stdout: string) => JSON.parse(stdout) as {
  status: string; changed: { item: string }[]; effect: { item: string; state: string }[]; needs_you: { reason_code: string; action: string }[];
  unchanged: { reason_code: string }[]; artifacts: { id: string }[];
};

describe("uninstall", () => {
  it("prints a plan and writes nothing without --yes or with --dry-run", async () => {
    const w = await installed();
    const before = snapshot(w.home);
    const calls = w.calls.length;

    const r = await uninstall(w);
    const out = parse(r.stdout);
    expect(r.code).toBe(2);
    expect(out.status).toBe("planned");
    expect(out.artifacts.map((a) => a.id)).toEqual(expect.arrayContaining([
      "service:sync", "service:watch", "service:serve", "git-hooks", "session-hooks", "tracked-overlays", "state", "device",
    ]));
    expect(out.artifacts.map((a) => a.id)).not.toContain("skill-links");
    expect(out.effect.every((e) => e.state === "planned")).toBe(true);

    expect(snapshot(w.home)).toEqual(before);
    expect(w.calls.length).toBe(calls);

    expect((await uninstall(w, "--dry-run")).code).toBe(0);
    expect(parse((await uninstall(w, "--dry-run", "--yes")).stdout).status).toBe("planned");
    expect(snapshot(w.home)).toEqual(before);
  }, 90_000);

  it("removes each artifact with --yes and leaves rendered links and MCP entries", async () => {
    const w = await installed();
    expect(isLink(link(w))).toBe(true);
    expect(existsSync(plist(w, "watch"))).toBe(true);
    expect(existsSync(hook(w))).toBe(true);
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^S /);
    expect(codex(w)).toContain("demo");
    w.calls.length = 0;

    const r = await uninstall(w, "--yes");
    const out = parse(r.stdout);
    expect(out.status).toBe("applied");

    for (const name of ["sync", "watch", "serve"]) expect(existsSync(plist(w, name))).toBe(false);
    expect(w.calls).toContainEqual(["launchctl", "bootout", "gui/501/com.enplace.watch"]);
    expect(existsSync(hook(w))).toBe(false);
    expect(readFileSync(w.at(".claude/settings.json"), "utf8")).not.toContain("cli.js");
    expect(git(w.app, "ls-files", "-v", "--", ".pi/settings.json")).toMatch(/^H /);
    expect(readFileSync(join(w.app, ".pi/settings.json"), "utf8")).toBe(SETTINGS);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);

    expect(isLink(link(w))).toBe(true);
    expect(codex(w)).toContain("demo");
    expect(out.unchanged.map((u) => u.reason_code)).toEqual(expect.arrayContaining(["links_kept", "not_touched"]));
    expect(existsSync(join(w.home, "skills/enplace.toml"))).toBe(true);
  }, 90_000);

  it("keeps stored credentials and lists their names under Needs you", async () => {
    const w = await installed();
    write(w.at(".config/enplace/secrets.toml"), `DEMO_TOKEN = "value"\n`);
    const out = parse((await uninstall(w, "--yes")).stdout);
    const creds = out.needs_you.filter((n) => n.reason_code.startsWith("credentials"));
    expect(creds.map((n) => n.reason_code)).toEqual(["credentials_kept", "credentials_file_kept"]);
    expect(creds[0]!.action).toContain("DEMO_TOKEN");
    expect(creds[0]!.action).toContain("delete-generic-password");
    expect(readFileSync(w.at(".config/enplace/secrets.toml"), "utf8")).toBe(`DEMO_TOKEN = "value"\n`);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(false);
  }, 90_000);

  it("--purge removes what it owns and leaves an unowned skill and server", async () => {
    const w = await installed();
    expect(isLink(link(w))).toBe(true);
    expect(Object.keys(loadState().links).length).toBeGreaterThan(0);

    const r = await uninstall(w, "--purge", "--yes");
    const out = parse(r.stdout);
    expect(out.status).toBe("applied");

    expect(isLink(link(w))).toBe(false);
    expect(existsSync(w.at(".codex/skills/pr"))).toBe(false);
    expect(codex(w)).not.toContain("demo");
    expect(codex(w)).toContain("[mcp_servers.mine]");
    expect(existsSync(w.at(".claude/skills/mine/SKILL.md"))).toBe(true);
    expect(out.unchanged.map((u) => u.reason_code)).not.toContain("links_kept");
    expect(existsSync(join(w.home, "skills/pr/SKILL.md"))).toBe(true);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 90_000);

  it("is a no-op when run again", async () => {
    const w = await installed();
    await uninstall(w, "--purge", "--yes");
    const before = snapshot(w.home);
    w.calls.length = 0;

    const r = await uninstall(w, "--purge", "--yes");
    const out = parse(r.stdout);
    expect(r.code).toBe(0);
    expect(out.status).toBe("no_change");
    expect(out.changed).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(snapshot(w.home)).toEqual(before);
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 90_000);

  it("keeps config and state when a removal fails, and a rerun finishes the job", async () => {
    const w = await installed();
    // git tracks the agent file that holds the hook, so the edit is refused
    git(w.at(".claude"), "init", "-q", "-b", "main");
    git(w.at(".claude"), "add", "settings.json");
    git(w.at(".claude"), "commit", "-q", "-m", "track");

    const first = parse((await uninstall(w, "--yes")).stdout);
    expect(first.needs_you.map((n) => n.reason_code)).toContain("agent_hook_failed");
    expect(existsSync(plist(w, "watch"))).toBe(false);
    expect(existsSync(hook(w))).toBe(false);
    expect(existsSync(w.at(".config/enplace/device.toml"))).toBe(true);
    expect(existsSync(w.at(".config/enplace/owned.json"))).toBe(true);
    expect(first.unchanged.map((u) => u.reason_code)).toContain("kept_for_rerun");

    rmSync(w.at(".claude/.git"), { recursive: true, force: true });
    const second = parse((await uninstall(w, "--yes")).stdout);
    expect(second.status).toBe("applied");
    expect(second.needs_you.map((n) => n.reason_code)).not.toContain("agent_hook_failed");
    expect(readFileSync(w.at(".claude/settings.json"), "utf8")).not.toContain("cli.js");
    expect(existsSync(w.at(".config/enplace"))).toBe(false);
  }, 120_000);
});
