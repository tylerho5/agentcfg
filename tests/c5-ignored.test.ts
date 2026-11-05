import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Two-clone syncs are IO heavy; keep them off the 5 s default under a loaded suite.
const slow = (name: string, fn: () => unknown) => it(name, fn, 30_000);
import { IGNORED, isDropping } from "../src/repo.js";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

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

const POLICY = `[targets]\neverywhere = { repos = "*" }\n[[rule]]\ngive = ["skill:tool"]\nto = "everywhere"\n`;
const SEED = { "tool/SKILL.md": "---\nname: tool\ndescription: t\n---\n", "tool/run.py": "print(1)\n" };

const DROPPINGS = [
  ["a uv virtualenv with a symlinked python", ".venv", (dir: string) => {
    mkdirSync(join(dir, ".venv/bin"), { recursive: true });
    writeFileSync(join(dir, ".venv/pyvenv.cfg"), "home = /usr/bin\n");
    symlinkSync("/usr/bin/python3", join(dir, ".venv/bin/python"));
  }],
  ["a node_modules with regular files", "node_modules", (dir: string) => {
    mkdirSync(join(dir, "node_modules/left-pad"), { recursive: true });
    writeFileSync(join(dir, "node_modules/left-pad/index.js"), "module.exports=1\n");
  }],
  ["a skill-local .env", ".env", (dir: string) => writeFileSync(join(dir, ".env"), "TOKEN=abc123\n")],
] as const;

describe("C5 tool droppings in a library skill", () => {
  it.each(DROPPINGS)("%s neither parks the sync nor reaches the remote", async (_label, name, make) => {
    const bare = remote(root, POLICY, { ...SEED });
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    make(join(a.clone, "tool"));
    const r = await sync({ scope: "all", quiet: false }, a.deps());
    expect(r.needsYou.map((n) => n.reason_code)).not.toContain("dirty_clone");
    expect(r.stages).toMatchObject({ intake: "done", capture: "done", commit: "done" });
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).not.toContain(`${"tool"}/${name}`);
    expect(git(a.clone, "status", "--porcelain")).toBe("");
    expect((await sync({ scope: "all", quiet: false }, a.deps())).status).toBe("no_change");
  }, 30_000);

  slow("names the new droppings in the managed ignore block and the drop filter", () => {
    for (const entry of [".venv/", "venv/", "node_modules/", ".env"]) expect(IGNORED).toContain(entry);
    for (const rel of ["tool/.venv/bin/python", "tool/venv/lib/x.py", "tool/node_modules/l/index.js", "tool/.env"]) {
      expect(isDropping(rel)).toBe(true);
    }
    expect(isDropping("tool/.env.example")).toBe(false);
    expect(isDropping("tool/notes.md")).toBe(false);
  });

  slow("writes the block into .gitignore", async () => {
    const bare = remote(root, POLICY, { ...SEED });
    const a = device(root, "a", bare);
    a.use();
    await sync({ scope: "all", quiet: false }, a.deps());
    const ignore = readFileSync(join(a.clone, ".gitignore"), "utf8");
    for (const entry of [".venv/", "node_modules/", ".env"]) expect(ignore).toContain(entry);
  });
});
