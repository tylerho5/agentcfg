import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Runner } from "../../src/exec.js";
import { CLAUDE_SPEC } from "../../src/memory/claude.js";
import { parseMemoryConfig } from "../../src/memory/config.js";
import { matchGlob } from "../../src/memory/glob.js";
import type { FolderStoreSpec } from "../../src/memory/spec.js";
import { applySlug, folderFor, listFolders, projectOf, resetProjectCache } from "../../src/memory/strategies.js";
import { tempDir } from "../helpers/git.js";

const FX = resolve(__dirname, "../fixtures/memory");
const env = { HOME: "/home/none", CLAUDE_CONFIG_DIR: join(FX, "claude"), PI_CODING_AGENT_DIR: join(FX, "pi/agent") };
const PI_SPEC = parseMemoryConfig(readFileSync(join(FX, "memory.toml"), "utf8")).stores.find((s) => s.id === "pi") as FolderStoreSpec;
const WT = "/Users/me/code/wt/.claude/worktrees/a";
const rootOf = async (p: string) => (p === WT ? "/Users/me/code/wt" : p);

beforeEach(resetProjectCache);

describe("store folders and projects", () => {
  it.each([
    { name: "claude", spec: CLAUDE_SPEC, folders: ["-Users-me-code-app/memory", "-Users-me-code-wt/memory"], projects: ["/Users/me/code/app", WT] },
    { name: "pi", spec: PI_SPEC, folders: ["--Users-me-code-x--"], projects: ["/Users/me/code/x"] },
  ])("$name: lists folders, finds each project, round-trips", async ({ spec, folders, projects }) => {
    const found = listFolders(spec, env);
    expect(found.map((f) => f.replace(/\\/g, "/"))).toEqual(folders.map((f) => expect.stringMatching(new RegExp(`/${f}$`))));
    for (const [i, folder] of found.entries()) {
      const project = await projectOf(spec, folder, env, undefined, rootOf);
      expect(project).toBe(projects[i]);
      const back = await folderFor(spec, await rootOf(project!), env);
      expect(back.replace(/\\/g, "/")).toBe(folder.replace(/\\/g, "/"));
    }
  });
});

it.each([
  { rule: CLAUDE_SPEC.folderFor, path: "/Users/me/.pi", want: "-Users-me--pi" },
  { rule: CLAUDE_SPEC.folderFor, path: String.raw`C:\Users\Tyler Ho\code\x`, want: "C--Users-Tyler-Ho-code-x" },
  { rule: PI_SPEC.folderFor, path: "/Users/me/code/x", want: "--Users-me-code-x--" },
  { rule: PI_SPEC.folderFor, path: "/Users/me/.pi", want: "--Users-me-.pi--" },
  { rule: PI_SPEC.folderFor, path: String.raw`C:\Users\Tyler Ho\x`, want: "--C--Users-Tyler Ho-x--" },
])("applySlug $path", ({ rule, path, want }) => {
  expect(applySlug((rule as Extract<FolderStoreSpec["folderFor"], { slug: unknown }>).slug, path)).toBe(want);
});

describe("project strategies", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir();
    mkdirSync(join(dir, "root", "f"), { recursive: true });
  });
  const spec = (project: FolderStoreSpec["project"], extra: Partial<FolderStoreSpec> = {}): FolderStoreSpec => ({
    ...PI_SPEC, root: join(dir, "root"), folders: "*", project, ...extra,
  });

  it("jsonl-field line=first ignores later lines", async () => {
    writeFileSync(join(dir, "root", "f", "a.jsonl"), '{"type":"x"}\n{"cwd":"/p"}\n');
    const s = spec({ strategy: "jsonl-field", files: "{folder}/*.jsonl", field: "cwd", line: "first" });
    expect(await projectOf(s, join(dir, "root", "f"), env)).toBeNull();
    expect(await projectOf({ ...s, project: { ...s.project, line: "any" } as FolderStoreSpec["project"] }, join(dir, "root", "f"), env)).toBe("/p");
  });

  it("jsonl-field tolerates bad JSON and missing files", async () => {
    writeFileSync(join(dir, "root", "f", "a.jsonl"), "not json\n{\"cwd\":\"/p\"}\n");
    const s = spec({ strategy: "jsonl-field", files: "{folder}/*.jsonl", field: "cwd", line: "any" });
    expect(await projectOf(s, join(dir, "root", "f"), env)).toBe("/p");
    expect(await projectOf(s, join(dir, "root", "nope"), env)).toBeNull();
  });

  it("match=folder compares a Windows folder path without regard to case", async () => {
    writeFileSync(join(dir, "root", "f", "a.jsonl"), '{"cwd":"C:\\\\Users\\\\x"}\n');
    const s = spec(
      { strategy: "jsonl-field", files: `${join(dir, "root", "f")}/*.jsonl`, field: "cwd", line: "first", match: "folder" },
      { folderFor: { strategy: "command", run: ["slug"] } },
    );
    const run: Runner = async () => ({ status: 0, stdout: "C:\\Store\\C--Users-x", stderr: "" });
    expect(await projectOf(s, "c:\\store\\c--Users-x", env, run)).toBe("C:\\Users\\x");
  });

  it("command strategy uses stdout and returns null on non-zero exit", async () => {
    const s = spec({ strategy: "command", run: ["where", "{name}"] });
    const ok: Runner = async (cmd, args) => ({ status: 0, stdout: `${cmd} ${args.join(",")}\n`, stderr: "" });
    const bad: Runner = async () => ({ status: 1, stdout: "ignored", stderr: "" });
    expect(await projectOf(s, join(dir, "root", "f"), env, ok)).toBe("where f");
    expect(await projectOf(s, join(dir, "root", "f"), env, bad)).toBeNull();
  });

  it("adapter module overrides both", async () => {
    writeFileSync(join(dir, "ad.mjs"), "export const projectOf = (f) => '/proj/' + f; export const folderFor = async (p) => '/folder' + p;");
    const s = spec({ strategy: "command", run: ["false"] }, { adapter: "ad.mjs" });
    const e = { ...env, AGENTCFG_MEMORY_REPO: dir };
    expect(await projectOf(s, "x", e)).toBe("/proj/x");
    expect(await folderFor(s, "/p", e)).toBe("/folder/p");
  });
});

it.each([
  { pattern: "*", rel: "a", want: true },
  { pattern: "*", rel: "a/b", want: false },
  { pattern: "*/memory", rel: "slug/memory", want: true },
  { pattern: "*/memory", rel: "slug/other", want: false },
  { pattern: "**", rel: "", want: true },
  { pattern: "**", rel: "a/b/c", want: true },
  { pattern: "a/**/z", rel: "a/z", want: true },
  { pattern: "a/**/z", rel: "a/b/c/z", want: true },
  { pattern: "~/.t3/scratch/**", rel: "~/.t3/scratch/a/b", want: true },
  { pattern: "~/.t3/scratch/**", rel: "~/.t3/other/a", want: false },
])("matchGlob $pattern vs $rel", ({ pattern, rel, want }) => {
  expect(matchGlob(pattern, rel)).toBe(want);
});
