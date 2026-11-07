import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { editFile, TrackedCheckError, TrackedPathError } from "../src/fsedit.js";
import { appendJournal } from "../src/journal.js";
import { setSecret } from "../src/secrets.js";
import { loadState, saveState } from "../src/state.js";
import { git, tempDir } from "./helpers/git.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = tempDir();
  delete process.env.XDG_CONFIG_HOME;
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  git(home, "init", "-q", "-b", "main");
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const cfg = () => join(home, ".config/agentcfg");
const event = { timestamp: "2026-11-04T00:00:00Z", event: "applied", item: "skill:pr", agent: "pi", scope: "user", layer: "config", before: "absent", after: "linked", reason_code: null };

const missing = async () => {
  throw Object.assign(new Error("spawn secret-tool ENOENT"), { code: "ENOENT" });
};

function stores() {
  mkdirSync(cfg(), { recursive: true });
  return {
    state: join(cfg(), "owned.json"),
    journal: join(cfg(), "journal.jsonl"),
    secrets: join(cfg(), "secrets.toml"),
  };
}

const INITIAL = { state: `{\n  "version": 1\n}\n`, journal: "", secrets: "" };

const contents = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([k, p]) => [k, readFileSync(p, "utf8")]));

describe("device stores refuse a tracked destination", () => {
  it.each(["state", "journal", "secrets"] as const)("%s", async (which) => {
    const files = stores();
    const original = INITIAL[which];
    for (const [k, p] of Object.entries(files)) writeFileSync(p, INITIAL[k as keyof typeof INITIAL]);
    git(home, "add", "-f", "-A");
    git(home, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "dotfiles");

    if (which === "state") {
      const r = saveState({ ...loadState(files.state), keys: { k: "v" } });
      expect(r?.reason_code).toBe("tracked_config");
      expect(r?.action).toContain(files.state);
    } else if (which === "journal") {
      const r = appendJournal([event]);
      expect(r?.reason_code).toBe("tracked_config");
      expect(r?.action).toContain(files.journal);
    } else {
      await expect(setSecret("TOKEN", "s3cret", { platform: "linux", run: missing, file: files.secrets }))
        .rejects.toBeInstanceOf(TrackedPathError);
    }
    expect(readFileSync(files[which], "utf8")).toBe(original);
    expect(git(home, "status", "--porcelain")).toBe("");
  });

  it("leaves no second copy of the ownership state when the save fails", () => {
    const dir = tempDir();
    const file = join(dir, "owned.json");
    mkdirSync(file);
    expect(() => saveState({ file, links: {}, keys: { k: "v" }, hashes: {} })).toThrow();
    expect(readdirSync(dir)).toEqual(["owned.json"]);
  });

  it("writes the stores when nothing tracks them", async () => {
    const files = stores();
    for (const [k, p] of Object.entries(files)) writeFileSync(p, INITIAL[k as keyof typeof INITIAL]);
    const state = saveState({ ...loadState(files.state), keys: { k: "v" } });
    const journal = appendJournal([event]);
    await setSecret("TOKEN", "s3cret", { platform: "linux", run: missing, file: files.secrets });
    expect([state, journal]).toEqual([null, null]);
    expect(JSON.parse(readFileSync(files.state, "utf8")).keys.k).toBe("v");
    expect(readFileSync(files.journal, "utf8")).toContain("skill:pr");
    expect(readFileSync(files.secrets, "utf8")).toContain("s3cret");
  });
});

describe("device stores refuse a tracked symlink", () => {
  it.each(["state", "secrets"] as const)("%s through a symlinked parent", async (which) => {
    const outside = tempDir();
    const target = join(outside, which);
    writeFileSync(target, INITIAL[which]);
    const files = stores();
    const entry = files[which];
    symlinkSync(target, entry);
    git(home, "add", "-f", entry);
    git(home, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "dotfiles");
    const alias = join(outside, "config");
    symlinkSync(cfg(), alias);
    const file = join(alias, which === "state" ? "owned.json" : "secrets.toml");

    if (which === "state") {
      expect(saveState({ file, links: {}, keys: { k: "v" }, hashes: {} })?.reason_code).toBe("tracked_config");
    } else {
      await expect(setSecret("TOKEN", "s3cret", { platform: "linux", run: missing, file }))
        .rejects.toBeInstanceOf(TrackedPathError);
    }
    expect(lstatSync(entry).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(INITIAL[which]);
    expect(git(home, "status", "--porcelain")).toBe("");
  });
});

describe("device stores resolve a symlinked folder before the tracked check", () => {
  const FILE = { state: "owned.json", journal: "journal.jsonl", secrets: "secrets.toml" } as const;
  it.each(["state", "journal", "secrets"] as const)("%s", async (which) => {
    // The shape stow and chezmoi create: the store folder is a link into a tracked dotfiles repo, and the
    // home above it is not itself a checkout.
    const userHome = tempDir();
    Object.assign(process.env, { HOME: userHome, USERPROFILE: userHome });
    const dots = tempDir();
    git(dots, "init", "-q", "-b", "main");
    mkdirSync(join(dots, "agentcfg"));
    const real = join(dots, "agentcfg", FILE[which]);
    writeFileSync(real, INITIAL[which]);
    git(dots, "add", "-f", "-A");
    git(dots, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "dotfiles");
    mkdirSync(join(userHome, ".config"));
    symlinkSync(join(dots, "agentcfg"), join(userHome, ".config", "agentcfg"));
    const file = join(userHome, ".config", "agentcfg", FILE[which]);

    if (which === "state") {
      const r = saveState({ file, links: {}, keys: { k: "v" }, hashes: {} });
      expect(r?.reason_code).toBe("tracked_config");
      expect(r?.action).toContain(file);
    } else if (which === "journal") {
      expect(appendJournal([event])?.reason_code).toBe("tracked_config");
    } else {
      await expect(setSecret("TOKEN", "s3cret", { platform: "linux", run: missing, file }))
        .rejects.toBeInstanceOf(TrackedPathError);
    }
    expect(readFileSync(real, "utf8")).toBe(INITIAL[which]);
    expect(git(dots, "status", "--porcelain")).toBe("");
  });

  it("writes the store through a symlinked folder nothing tracks", () => {
    const userHome = tempDir();
    Object.assign(process.env, { HOME: userHome, USERPROFILE: userHome });
    const dots = tempDir();
    git(dots, "init", "-q", "-b", "main");
    mkdirSync(join(dots, "agentcfg"));
    mkdirSync(join(userHome, ".config"));
    symlinkSync(join(dots, "agentcfg"), join(userHome, ".config", "agentcfg"));
    const file = join(userHome, ".config", "agentcfg", "owned.json");
    expect(saveState({ file, links: {}, keys: { k: "v" }, hashes: {} })).toBeNull();
    expect(JSON.parse(readFileSync(join(dots, "agentcfg/owned.json"), "utf8")).keys.k).toBe("v");
  });
});

describe("editFile tracked check", () => {
  it("finds the repo from the nearest existing ancestor", async () => {
    const file = join(home, ".codex/config.toml");
    mkdirSync(join(home, ".codex"));
    writeFileSync(file, "a = 1\n");
    git(home, "add", "-f", ".codex/config.toml");
    git(home, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "dotfiles");
    const before = readFileSync(file, "utf8");
    const { rmSync } = await import("node:fs");
    rmSync(join(home, ".codex"), { recursive: true, force: true });

    await expect(editFile(file, () => "b = 2\n")).rejects.toBeInstanceOf(TrackedPathError);
    expect(existsSync(file)).toBe(false);
    expect(before).toBe("a = 1\n");
  });

  it("refuses the write when it cannot tell whether git tracks the file", async () => {
    const file = join(home, ".codex/config.toml");
    mkdirSync(join(home, ".codex"));
    writeFileSync(file, "a = 1\n");
    await expect(editFile(file, () => "b = 2\n", { gitBin: join(home, "no-such-git") })).rejects.toBeInstanceOf(TrackedCheckError);
    expect(readFileSync(file, "utf8")).toBe("a = 1\n");
  });

  it("still writes a file outside any repository", async () => {
    const dir = tempDir();
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}");
    expect(await editFile(file, () => `{"a":1}`)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`{"a":1}`);
  });
});
