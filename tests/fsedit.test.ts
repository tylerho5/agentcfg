import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editFile, EditConflictError, TrackedPathError } from "../src/fsedit.js";
import { git, tempDir } from "./helpers/git.js";

function setup() {
  const dotfiles = tempDir();
  git(dotfiles, "init", "-q", "-b", "main");
  const home = tempDir();
  mkdirSync(join(home, ".codex"));
  return { dotfiles, link: join(home, ".codex/config.toml") };
}

describe("editFile", () => {
  it("refuses a config that is tracked through a symlink", async () => {
    const { dotfiles, link } = setup();
    writeFileSync(join(dotfiles, "config.toml"), "a = 1\n");
    git(dotfiles, "add", "-A");
    git(dotfiles, "commit", "-q", "-m", "x");
    symlinkSync(join(dotfiles, "config.toml"), link);
    await expect(editFile(link, () => "b = 2\n")).rejects.toBeInstanceOf(TrackedPathError);
    expect(readFileSync(join(dotfiles, "config.toml"), "utf8")).toBe("a = 1\n");
  });

  it("writes through an untracked symlink, keeping the link and the mode", async () => {
    const { dotfiles, link } = setup();
    const real = join(dotfiles, "config.toml");
    writeFileSync(real, "a = 1\n");
    chmodSync(real, 0o600);
    symlinkSync(real, link);
    expect(await editFile(link, (c) => `${c}b = 2\n`)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("a = 1\nb = 2\n");
    expect(statSync(real).mode & 0o777).toBe(0o600);
  });

  it("re-reads and re-applies after the file moves under it", async () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    writeFileSync(file, "a = 1\n");
    let writes = 0;
    const moved = () => {
      if (writes++ === 0) writeFileSync(file, "a = 1\nuser = 9\n");
    };
    expect(await editFile(file, (c) => `${c}b = 2\n`, { beforeReplace: moved })).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("a = 1\nuser = 9\nb = 2\n");
  });

  it("reports a conflict and cleans its temp file when the file keeps changing", async () => {
    const dir = tempDir();
    const file = join(dir, "config.toml");
    writeFileSync(file, "a = 0\n");
    let writes = 0;
    const moving = () => writeFileSync(file, `a = ${++writes}\n`);
    await expect(editFile(file, (c) => `${c}b = 2\n`, { beforeReplace: moving }))
      .rejects.toBeInstanceOf(EditConflictError);
    expect(readdirSync(dir)).toEqual(["config.toml"]);
    expect(readFileSync(file, "utf8")).toBe(`a = ${writes}\n`);
  });

  it("leaves no temp file when the replace fails", async () => {
    const dir = tempDir();
    const file = join(dir, "settings.json");
    writeFileSync(file, "{}\n");
    const fail = () => {
      throw new Error("EBUSY");
    };
    await expect(editFile(file, () => `{"a":1}`, { beforeReplace: fail })).rejects.toThrow("EBUSY");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
  });
});
