import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import type { Runner } from "../src/exec.js";
import { parseInventory } from "../src/inventory.js";
import { sync } from "../src/sync.js";
import { setupCli } from "./helpers/cli-fixture.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote, skillFolder, type Dev } from "./helpers/two-clone.js";

const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);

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

function install(d: Dev, id: string, skill: string) {
  const dir = join(d.home, "plugins", id);
  skillFolder(join(dir, "skills"), skill);
  mkdirSync(join(d.home, ".claude/plugins"), { recursive: true });
  writeFileSync(join(d.home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ plugins: { [id]: [{ scope: "user", installPath: dir }] } }));
}

const connectors = (stdout: string): Runner => async (cmd, args) =>
  ({ status: 0, stdout: cmd === "claude" && args[0] === "mcp" && args[1] === "list" ? stdout : "", stderr: "" });
const GMAIL = "claude.ai Gmail: https://gmail.mcp.claude.com/mcp - ✓ Connected\n";

const policyOf = (d: Dev) => readFileSync(join(d.clone, "agentcfg.toml"), "utf8");
const inventoryOf = (d: Dev, name: string) => parseInventory(name, readFileSync(join(d.clone, "devices", `${name}.toml`), "utf8"));

describe("per-device inventory", () => {
  slow("two devices with different plugins sync in turn without rewriting agentcfg.toml", async () => {
    const bare = remote(root);
    const a = device(root, "a", bare);
    const b = device(root, "b", bare);
    install(a, "alpha@m", "s1");
    install(b, "beta@m", "s2");
    const step = async (d: Dev) => {
      d.use();
      return sync({ scope: "all", quiet: false }, d.deps({ run: connectors(d === a ? GMAIL : "") }));
    };
    await step(a);
    const policy = policyOf(a);
    for (let i = 0; i < 2; i++) {
      for (const d of [b, a]) {
        await step(d);
        expect(policyOf(d)).toBe(policy);
      }
    }
    const head = git(bare, "rev-parse", "main");
    for (const d of [b, a]) expect((await step(d)).status).toBe("no_change");
    expect(git(bare, "rev-parse", "main")).toBe(head);
    const own = (name: string) => inventoryOf(b, name);
    expect(own("a").plugins.map((p) => p.id)).toEqual(["alpha@m"]);
    expect(Object.keys(own("a").external)).toEqual(["connector:Gmail", "plugin:alpha"]);
    expect(own("b").plugins.map((p) => p.id)).toEqual(["beta@m"]);
    expect(Object.keys(own("b").external)).toEqual(["plugin:beta"]);
  });

  slow("strips an [external] section an older build wrote, once, without copying it into a device file", async () => {
    const old = `# 4 · External (written by agentcfg; read-only)\n[external."plugin:old"]\nagents   = ["claude"]\nprovides = ["skill:old:x"]\n`;
    const bare = remote(root, `# policy\n\n${old}`);
    const a = device(root, "a", bare);
    install(a, "alpha@m", "s1");
    a.use();
    const first = await sync({ scope: "all", quiet: false }, a.deps());
    expect(first.unchanged.filter((u) => u.reason_code === "external_moved")).toHaveLength(1);
    expect(git(bare, "show", "main:agentcfg.toml")).not.toContain("external");
    expect(git(bare, "show", "main:devices/a.toml")).not.toContain("plugin:old");
    const second = await sync({ scope: "all", quiet: false }, a.deps());
    expect(second.unchanged.map((u) => u.reason_code)).not.toContain("external_moved");
  });

  it("explain names a plugin another device's inventory records", async () => {
    const inv = `[external."plugin:corp-skills"]\nowner    = "user, installed plugin"\nagents   = ["claude"]\nprovides = ["skill:corp-skills:executing-plans"]\n`;
    const fx = setupCli(undefined, { "devices/workstation.toml": inv });
    try {
      const r = await run(["explain", "skill:corp-skills:executing-plans"], fx.deps);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("devices/workstation.toml records plugin:corp-skills, owned by user, installed plugin");
    } finally {
      fx.restore();
    }
  });
});
