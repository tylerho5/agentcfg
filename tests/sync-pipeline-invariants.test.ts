import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../src/exec.js";
import { exitCode } from "../src/output.js";
import { status } from "../src/status.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, later, linkTarget, remote, type Dev } from "./helpers/two-clone.js";
import { makeUpstream } from "./helpers/upstream.js";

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

// Two-clone syncs are IO heavy on Windows; give them room under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 60_000);

const dev = (name: string, bare: string): Dev => {
  const d = device(root, name, bare);
  writeFileSync(join(d.home, ".config/agentcfg/device.toml"), `device = "${name}"\nrepo = ${JSON.stringify(d.clone)}\nsearch_roots = []\n`);
  return d;
};

describe("sync run pipeline invariants", () => {
  slow("renders the converged policy when push retry integrates remote commits", async () => {
    const bare = remote(root, "[skills]\npr = {}\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = dev("a", bare);
    const b = dev("b", bare);

    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    git(b.clone, "pull", "-q");
    expect(linkTarget(join(a.home, ".agents/skills/pr"))).toBe(realpathSync(join(a.clone, "pr")));

    // Device A adds a local Pi MCP server with an env var so capture calls getSecret right before commitStage.
    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(dirname(piFile), { recursive: true });
    writeFileSync(piFile, JSON.stringify({ mcpServers: { local_srv: { command: "local-srv", env: { LOCAL_TOK: "secret1" } } } }));

    let pushedRemote = false;
    const secrets = new Map<string, string>();
    const r = await sync({ scope: "all", quiet: false }, a.deps({
      setSecret: async (name, value) => { secrets.set(name, value); },
      getSecret: async (name) => {
        if (!pushedRemote && name === "LOCAL_TOK") {
          pushedRemote = true;
          // Meanwhile Device B denies skill:pr and adds mcp:remote_srv on origin.
          writeFileSync(
            join(b.clone, "agentcfg.toml"),
            '[skills]\npr = { agents = [] }\n\n[mcp.remote_srv]\ncommand = "remote-srv"\n',
          );
          git(b.clone, "commit", "-qam", "agentcfg: deny pr and add remote_srv");
          git(b.clone, "push", "-q");
        }
        return secrets.get(name) ?? null;
      },
    }));

    expect(r.pushed).toBe(true);
    expect(r.counts.pulled_commits).toBe(1);
    expect(r.needsYou).toEqual([]);
    // Converged render: remote_srv is rendered and skill:pr is unlinked in this very sync run.
    expect(existsSync(join(a.home, ".agents/skills/pr"))).toBe(false);
    expect(readFileSync(join(a.home, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.remote_srv]");
    expect(readFileSync(join(a.home, ".codex/config.toml"), "utf8")).toContain("[mcp_servers.local_srv]");

    const after = await status(a.deps({ getSecret: async (n) => secrets.get(n) ?? null }));
    expect(after.needsYou.map((n) => n.reason_code)).not.toContain("config_drift");
  });

  slow("reconciles a dropped follow move and renders the remote pin when push retry replays over a rollback", async () => {
    const up = makeUpstream({ "skills/grilling/SKILL.md": "---\nname: grilling\n---\nv1\n" });
    const rolledBack = up.head();
    const pinned = up.commit({ "skills/grilling/SKILL.md": "---\nname: grilling\n---\nv2\n" });
    const initialPolicy = `[sources.matt]\nrepo = ${JSON.stringify(up.url)}\nfollow = true\npin = "${pinned}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n`;
    const bare = remote(root, initialPolicy);
    const a = dev("a", bare);
    const b = dev("b", bare);

    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    git(b.clone, "pull", "-q");
    expect(realpathSync(join(a.home, ".claude/skills/grilling"))).toContain(join("pins", pinned));

    // Upstream moves to head; A's sync will try to auto-follow pinned -> head.
    const head = up.commit({ "skills/grilling/SKILL.md": "---\nname: grilling\n---\nv3\n" });
    let rolledRemote = false;
    const baseRun: Runner = async (cmd, args) => {
      // Trigger B's rollback push during A's external stage (claude mcp list), after follow wrote head and before commitStage pushes.
      if (!rolledRemote && cmd === "claude" && args[0] === "mcp" && args[1] === "list") {
        rolledRemote = true;
        writeFileSync(
          join(b.clone, "agentcfg.toml"),
          `[sources.matt]\nrepo = ${JSON.stringify(up.url)}\npin = "${rolledBack}"\npick = ["grilling"]\nmodes = { claude = "flat", codex = "flat", pi = "flat" }\n`,
        );
        git(b.clone, "commit", "-qam", "agentcfg: rollback matt");
        git(b.clone, "push", "-q");
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const r = await sync({ scope: "all", quiet: false }, a.deps({ run: baseRun }));
    expect(rolledRemote).toBe(true);
    expect(r.pushed).toBe(true);
    expect(r.counts.pulled_commits).toBe(1);
    expect(r.counts.pushed_commits).toBe(0);
    // The follow move was discarded by replay, so render serves rolledBack (not head) and changed does not claim source_follow.
    expect(realpathSync(join(a.home, ".claude/skills/grilling"))).toContain(join("pins", rolledBack));
    expect(realpathSync(join(a.home, ".claude/skills/grilling"))).not.toContain(join("pins", head));
    expect(r.changed.some((c) => c.operation === "source_follow")).toBe(false);
  });

  slow("counts only remote commits in pulled_commits across dirty recovery and rebase", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = dev("a", bare);
    const b = dev("b", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());

    // Case 1: Settled skill edit with 0 remote commits must report pulled_commits = 0, pushed_commits = 1.
    writeFileSync(join(a.clone, "pr/notes.md"), "settled\n");
    const r1 = await sync({ scope: "all", quiet: false }, a.deps({ clock: later }));
    expect(r1.needsYou).toEqual([]);
    expect(r1.pushed).toBe(true);
    expect(r1.counts.pulled_commits).toBe(0);
    expect(r1.counts.pushed_commits).toBe(1);

    // Case 2: One local agentcfg commit + one remote commit -> rebaseOwnCommits counts only the 1 remote commit.
    git(b.clone, "pull", "-q");
    writeFileSync(join(b.clone, "README.md"), "from b\n");
    git(b.clone, "add", "README.md");
    git(b.clone, "commit", "-qm", "readme from b");
    git(b.clone, "push", "-q");

    writeFileSync(join(a.clone, "pr/notes.md"), "settled 2\n");
    const r2 = await sync({ scope: "all", quiet: false }, a.deps({ clock: later }));
    expect(r2.needsYou).toEqual([]);
    expect(r2.pushed).toBe(true);
    expect(r2.counts.pulled_commits).toBe(1);
    expect(r2.counts.pushed_commits).toBe(1);
  });

  slow("does not emit duplicate dirty_clone when committing settled skill edits fails", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = dev("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());

    git(a.clone, "config", "--unset", "user.name");
    git(a.clone, "config", "--unset", "user.email");
    writeFileSync(join(a.clone, "pr/notes.md"), "mine\n");

    const r = await sync({ scope: "all", quiet: false }, a.deps({ clock: later }));
    expect(r.needsYou.map((n) => n.reason_code)).toEqual(["uncommitted_sync_edits"]);
    expect(r.needsYou[0]!.action).toMatch(/Could not commit your edits to skill:pr/);
    expect(r.needsYou[0]!.action).not.toMatch(/agentcfg wrote/);
  });

  slow("treats an unsettled library skill edit as a settling note in sync and status, not Needs you", async () => {
    const bare = remote(root, "# policy\n", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
    const a = dev("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());

    writeFileSync(join(a.clone, "pr/notes.md"), "typing...\n");
    const now = new Date();
    const r = await sync({ scope: "all", quiet: false }, a.deps({ clock: () => now }));
    expect(exitCode(r)).toBe(0);
    expect(r.needsYou).toEqual([]);
    expect(r.stages.intake).toBe("not_run");
    expect(r.stages.render).toBe("done");
    expect(r.unchanged.map((u) => u.reason_code)).toContain("skill_edits_settling");

    const st = await status(a.deps({ clock: () => now }));
    expect(st.needsYou.map((n) => n.reason_code)).not.toContain("dirty_clone");
    expect(st.unchanged.map((u) => u.reason_code)).toContain("skill_edits_settling");
  });

  slow("does not mutate in-memory policy or render unpersisted servers when capture policy write fails", async () => {
    const bare = remote(root, "");
    const a = dev("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());

    const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
    mkdirSync(dirname(piFile), { recursive: true });
    writeFileSync(piFile, JSON.stringify({ mcpServers: { fresh: { command: "fresh", env: { FRESH_TOK: "tok" } } } }));

    // Block writeAtomic's temp path with a directory right when capture checks the secret so writeAtomic throws EISDIR on every OS.
    const tmpBlocker = join(a.clone, `agentcfg.toml.${process.pid}.tmp`);
    try {
      const r = await sync({ scope: "all", quiet: false }, a.deps({
        getSecret: async (name) => {
          if (name === "FRESH_TOK" && !existsSync(tmpBlocker)) mkdirSync(tmpBlocker);
          return null;
        },
      }));
      expect(r.stages.capture).toBe("failed");
      expect(readFileSync(join(a.clone, "agentcfg.toml"), "utf8")).not.toContain("fresh");
      // Pi keeps its native server (hold = !captured), and Codex must NOT receive the unpersisted server.
      expect(JSON.parse(readFileSync(piFile, "utf8")).mcpServers.fresh.command).toBe("fresh");
      const codexFile = join(a.home, ".codex/config.toml");
      if (existsSync(codexFile)) expect(readFileSync(codexFile, "utf8")).not.toContain("fresh");
    } finally {
      rmSync(tmpBlocker, { recursive: true, force: true });
    }
  });

  slow("marks render failed and omits in_sync when a render destination returns a failure", async () => {
    const bare = remote(root, '[mcp.demo]\ncommand = "demo"\n');
    const a = dev("a", bare);
    a.use();
    const run: Runner = async (cmd, args) => {
      if (cmd === "claude" && args[1] === "add-json") return { status: 1, stdout: "", stderr: "boom" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const r = await sync({ scope: "all", quiet: false }, a.deps({ run }));
    expect(r.stages.render).toBe("failed");
    expect(r.unchanged.map((u) => u.reason_code)).not.toContain("in_sync");
    expect(r.needsYou.map((n) => n.reason_code)).toContain("mcp_failed");
  });

  slow("offline with an unreadable policy does not claim it rendered from the local file", async () => {
    const bare = remote(root, '[mcp.demo]\ncommand = "demo"\n');
    const a = dev("a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    git(a.clone, "rm", "-q", "agentcfg.toml");
    git(a.clone, "commit", "-qm", "drop policy");
    git(a.clone, "remote", "set-url", "origin", "http://127.0.0.1:9/x.git");
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.stages.render).toBe("not_run");
    const offline = r.unchanged.find((u) => u.reason_code === "pull_offline");
    expect(offline).toBeDefined();
    expect(offline!.reason).not.toMatch(/rendered from/);
    expect(offline!.reason).toMatch(/did not render/);
  });
});
