import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sync } from "../src/sync.js";
import { git, tempDir } from "./helpers/git.js";
import { device, remote } from "./helpers/two-clone.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const sh = (p: string) => `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;

it("commits what the sync wrote and leaves a skill edit made during the sync uncommitted", async () => {
  const root = tempDir();
  const bare = remote(root, "", { "pr/SKILL.md": "---\nname: pr\ndescription: test\n---\n" });
  const a = device(root, "a", bare);
  a.use();
  await sync({ scope: "all", quiet: true }, a.deps());

  // Capture writes the policy this run; the skill edit lands while the sync fetches.
  const piFile = join(a.home, ".pi/agent/mcp-adapter.json");
  mkdirSync(dirname(piFile), { recursive: true });
  writeFileSync(piFile, JSON.stringify({ mcpServers: { fresh: { command: "fresh" } } }));
  const skill = join(a.clone, "pr", "SKILL.md");
  const script = join(root, "edit-during-fetch.sh");
  writeFileSync(script, `printf 'half-written\\n' >> ${sh(skill)}\ngit config --file ${sh(join(a.clone, ".git", "config"))} --unset remote.origin.uploadpack\nexec git upload-pack "$@"\n`);
  git(a.clone, "config", "remote.origin.uploadpack", `sh ${sh(script)}`);

  const r = await sync({ scope: "all", quiet: true }, a.deps());
  expect(r.pushed).toBe(true);
  expect(git(bare, "show", "main:agentcfg.toml")).toContain("fresh");
  expect(git(bare, "show", "main:pr/SKILL.md")).not.toContain("half-written");
  expect(readFileSync(skill, "utf8")).toContain("half-written");
  expect(git(a.clone, "status", "--porcelain")).toBe("M pr/SKILL.md");
}, 60_000);
