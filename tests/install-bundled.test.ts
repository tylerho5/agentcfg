import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureBundledSkill, installDevice } from "../src/install.js";
import { git, tempDir } from "./helpers/git.js";
import { installFixture, restoreEnv, saveEnv } from "./helpers/install.js";

let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = saveEnv();
});
afterEach(() => restoreEnv(saved));

const bundled = (body: string, extra: Record<string, string> = {}): string => {
  const dir = tempDir();
  writeFileSync(join(dir, "SKILL.md"), body);
  for (const [rel, content] of Object.entries(extra)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
};

describe("install places the bundled skill before the services start", () => {
  it("has the skill in the library when the sync service boots", async () => {
    const f = installFixture();
    const seen: boolean[] = [];
    const inner = f.deps.run!;
    f.deps.run = async (cmd, args, o) => {
      if (cmd === "launchctl" && args[0] === "bootstrap" && args[2]!.includes("sync")) {
        seen.push(existsSync(join(f.home, "skills/managing-enplace-config/SKILL.md")));
      }
      return inner(cmd, args, o);
    };
    await installDevice({ repoUrl: f.bare, triggers: { timer: true } }, f.deps);
    expect(seen).toEqual([true]);
  }, 30_000);

  it("places it from sync, which already holds the lock", async () => {
    const f = installFixture();
    const clone = join(f.home, "skills");
    git(f.home, "clone", "-q", f.bare, clone);
    mkdirSync(join(f.home, ".config", "enplace"), { recursive: true });
    writeFileSync(join(f.home, ".config", "enplace", "sync.lock"), JSON.stringify({ pid: 999999, host: "x", at: Date.now(), owner: "x" }));
    const r = await ensureBundledSkill(clone, readFileSync(join(clone, "enplace.toml"), "utf8"), {});
    expect(r.changed.map((c) => c.operation)).toContain("adopt");
    expect(r.text).toContain("managing-enplace-config = {}");
    expect(existsSync(join(clone, "managing-enplace-config/SKILL.md"))).toBe(true);
  }, 30_000);
});

describe("bundled skill version", () => {
  it("reports an older copy without a version stamp instead of skipping it", async () => {
    const f = installFixture();
    const old = bundled("---\nname: managing-enplace-config\ndescription: old\n---\n");
    await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: old, version: "1.0.0" });
    const copy = join(f.home, "skills/managing-enplace-config");
    rmSync(join(copy, ".enplace.json"));
    git(join(f.home, "skills"), "commit", "-qam", "old installation without stamp");
    git(join(f.home, "skills"), "push", "-q");
    const upgraded = await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: bundled("---\nname: managing-enplace-config\ndescription: new\n---\n"), version: "2.0.0" });
    expect(upgraded.needsYou.map((n) => n.reason_code)).toContain("bundled_skill_outdated");
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("description: old");
  }, 30_000);

  it("refreshes an unmodified copy and reports an edited one", async () => {
    const f = installFixture();
    const v1 = bundled("---\nname: managing-enplace-config\ndescription: v1\n---\n");
    await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v1, version: "1.0.0" });
    const copy = join(f.home, "skills/managing-enplace-config");
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("v1");
    expect(JSON.parse(readFileSync(join(copy, ".enplace.json"), "utf8"))).toMatchObject({ version: "1.0.0" });

    const v2 = bundled("---\nname: managing-enplace-config\ndescription: v2\n---\n");
    const upgraded = await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v2, version: "2.0.0" });
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("v2");
    expect(JSON.parse(readFileSync(join(copy, ".enplace.json"), "utf8"))).toMatchObject({ version: "2.0.0" });
    expect(upgraded.needsYou.map((n) => n.reason_code)).not.toContain("bundled_skill_outdated");

    writeFileSync(join(copy, "SKILL.md"), "---\nname: managing-enplace-config\ndescription: mine\n---\n");
    const v3 = bundled("---\nname: managing-enplace-config\ndescription: v3\n---\n");
    const edited = await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v3, version: "3.0.0" });
    expect(edited.needsYou.map((n) => n.reason_code)).toContain("bundled_skill_outdated");
    expect(readFileSync(join(copy, "SKILL.md"), "utf8")).toContain("mine");
    expect(JSON.parse(readFileSync(join(copy, ".enplace.json"), "utf8"))).toMatchObject({ version: "2.0.0" });
  }, 30_000);

  it("refreshes nested reference files added and removed across versions", async () => {
    const f = installFixture();
    const v1 = bundled("---\nname: managing-enplace-config\ndescription: flat\n---\n");
    await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v1, version: "1.0.0" });
    const copy = join(f.home, "skills/managing-enplace-config");

    const v2 = bundled("---\nname: managing-enplace-config\ndescription: split\n---\n", {
      "references/a.md": "ref a\n",
      "references/b.md": "ref b\n",
    });
    const upgraded = await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v2, version: "2.0.0" });
    expect(upgraded.needsYou).toEqual([]);
    expect(readFileSync(join(copy, "references/a.md"), "utf8")).toBe("ref a\n");
    expect(readFileSync(join(copy, "references/b.md"), "utf8")).toBe("ref b\n");

    const v3 = bundled("---\nname: managing-enplace-config\ndescription: trimmed\n---\n", {
      "references/a.md": "ref a v3\n",
    });
    await installDevice({ repoUrl: f.bare }, { ...f.deps, bundledSkill: v3, version: "3.0.0" });
    expect(readFileSync(join(copy, "references/a.md"), "utf8")).toBe("ref a v3\n");
    expect(existsSync(join(copy, "references/b.md"))).toBe(false);
  }, 30_000);
});
