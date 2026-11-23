import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);
import { NAME } from "../src/name.js";
import { listLibrary } from "../src/device.js";
import { defineItem, editReach } from "../src/policy/edit.js";
import { parsePolicy } from "../src/policy/parse.js";
import { commitAndPush, pull } from "../src/repo.js";
import { visible } from "../src/policy/resolve.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote, skillFolder } from "./helpers/two-clone.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  root = tempDir();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const POLICY = `[mcp.ctx]\ncommand = "ctx"\n`;
const clones = (bare: string, name: string) => [...new Set(git(bare, "ls-tree", "-r", "--name-only", "main").split("\n").filter((p) => p.startsWith(`${name}/`)))];

describe("C4 semantic replay of conflicting agentcfg commits", () => {
  slow("replays an offline adoption onto a remote that adopted another skill", async () => {
    const bare = remote(root, POLICY);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);

    b.use();
    renameSync(bare, `${bare}.off`);
    skillFolder(join(b.home, ".claude/skills"), "beta");
    const b1 = await sync({ scope: "all", quiet: false }, b.deps());
    expect(b1.pushed).toBe(false);
    renameSync(`${bare}.off`, bare);

    a.use();
    skillFolder(join(a.home, ".claude/skills"), "alpha");
    const ra = await sync({ scope: "all", quiet: false }, a.deps());
    expect(ra.pushed).toBe(true);

    b.use();
    let last = await sync({ scope: "all", quiet: false }, b.deps());
    expect(last.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    expect(git(b.clone, "status", "--porcelain")).toBe("");
    for (let i = 0; i < 2; i++) {
      b.use();
      last = await sync({ scope: "all", quiet: false }, b.deps());
      expect(last.needsYou.map((n) => n.reason_code)).not.toContain("diverged_clone");
    }
    const text = readFileSync(join(b.clone, "agentcfg.toml"), "utf8");
    const p = parsePolicy(text, ["alpha", "beta"]).policy;
    expect(p.reach["skill:alpha"]).toBeDefined();
    expect(p.reach["skill:beta"]).toBeDefined();
    expect(clones(bare, "alpha")).not.toEqual([]);
    expect(clones(bare, "beta")).not.toEqual([]);
    expect(git(b.clone, "status", "-sb")).not.toContain("ahead");

    a.use();
    const final = await sync({ scope: "all", quiet: false }, a.deps());
    expect(final.needsYou).toEqual([]);
    expect(visible(parsePolicy(readFileSync(join(a.clone, "agentcfg.toml"), "utf8"), ["alpha", "beta"]).policy, "skill:beta", "claude", "github.com/x/y")).toBe(true);
  });

  slow("replays a change command's edit when the other device also changed the policy", async () => {
    const bare = remote(root, POLICY);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    b.use();
    await sync({ scope: "all", quiet: false }, b.deps());

    // b goes offline and runs a give-shaped edit, committed the way a command commits it
    b.use();
    git(b.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    const before = readFileSync(join(b.clone, "agentcfg.toml"), "utf8");
    const mine = parsePolicy(before, [...listLibrary(b.clone).keys()]).policy;
    writeFileSync(join(b.clone, "agentcfg.toml"), editReach(before, mine, "mcp:ctx", "deny", { agents: ["pi"], repos: null }).text);
    const pushed = await commitAndPush(b.clone, `${NAME}: deny mcp:ctx --agent pi`, ["agentcfg.toml"]);
    expect(pushed.pushed).toBe(false);

    // a changes the server's definition meanwhile and pushes
    a.use();
    const remoteText = readFileSync(join(a.clone, "agentcfg.toml"), "utf8");
    writeFileSync(join(a.clone, "agentcfg.toml"), defineItem(remoteText, "mcp:ctx", { command: "ctx", args: ["--fast"] }));
    git(a.clone, "commit", "-qam", `${NAME}: define mcp:ctx`);
    git(a.clone, "push", "-q");

    b.use();
    git(b.clone, "remote", "set-url", "origin", bare);
    const state = await pull(b.clone);
    expect(state.state).not.toBe("diverged");
    const p = parsePolicy(readFileSync(join(b.clone, "agentcfg.toml"), "utf8"), []).policy;
    expect(p.mcp.ctx).toEqual({ command: "ctx", args: ["--fast"] });
    expect(p.reach["mcp:ctx"]?.rects[0]?.agents).toEqual({ kind: "except", in: null, except: ["pi"] });
    const r = await sync({ scope: "all", quiet: false }, b.deps());
    expect(r.needsYou).toEqual([]);
    expect(r.pushed).toBe(true);
  });
});
