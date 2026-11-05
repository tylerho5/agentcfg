import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../../src/exec.js";
import type { InstallDeps } from "../../src/install.js";
import { git, tempDir } from "./git.js";

export const ENV_KEYS = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"];

export const saveEnv = (): Record<string, string | undefined> => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

export function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export const DEFAULT_POLICY = `[targets]\neverywhere = { repos = "*" }\n\n[[rule]]\ngive = ["skill:pr"]\nto   = "everywhere"\n`;

export interface InstallFixture {
  root: string;
  bare: string;
  home: string;
  deps: InstallDeps;
  calls: string[][];
}

// A bare skills remote seeded with one policy, one skill, and a device HOME under it.
export function installFixture(policy = DEFAULT_POLICY, skills: Record<string, string> = { pr: "---\nname: pr\ndescription: test\n---\n" }): InstallFixture {
  const root = tempDir();
  const bare = join(root, "skills.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(root, "seed");
  git(root, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-B", "main");
  writeFileSync(join(seed, "agentcfg.toml"), policy);
  for (const [name, body] of Object.entries(skills)) {
    mkdirSync(join(seed, name), { recursive: true });
    writeFileSync(join(seed, name, "SKILL.md"), body);
  }
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=s", "-c", "user.email=s@example.com", "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "-u", "origin", "main");

  const home = join(root, "home");
  mkdirSync(join(home, "code", "proj"), { recursive: true });
  git(join(home, "code", "proj"), "init", "-q", "-b", "main");
  for (const k of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  });
  writeFileSync(join(home, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.com\n");

  const calls: string[][] = [];
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: "", stderr: "" };
  };
  const deps: InstallDeps = {
    run, env: process.env, cwd: home, getSecret: async () => null, setSecret: async () => undefined,
    managedSettingsFile: join(home, "managed-settings.json"), platform: "darwin", hostname: "testbox", uid: 501,
    launch: { node: process.execPath, cli: "/opt/agentcfg/dist/cli.js" },
  };
  return { root, bare, home, deps, calls };
}
