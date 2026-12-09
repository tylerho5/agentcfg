import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";

const ALLOWED = ["dist/", "skills/", "README.md", "LICENSE", "package.json"];

const relativeLinks = (file: string): string[] => {
  const out: string[] = [];
  let inFence = false;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.startsWith("```")) { inFence = !inFence; continue; }
    if (inFence) continue;
    for (const match of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1]!;
      if (/^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
      out.push(target.split("#")[0]!);
    }
  }
  return out;
};

test("npm pack contains only the published files", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", cwd: process.cwd(), shell: process.platform === "win32" });
  const parsed = JSON.parse(out);
  const files: { path: string; mode: number }[] = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]).files;
  const paths = files.map((f) => f.path);
  expect(paths.filter((p) => !ALLOWED.some((a) => p.startsWith(a)))).toEqual([]);
  expect(paths).toContain("dist/cli.js");
  expect(paths).toContain("skills/managing-enplace-config/SKILL.md");
  for (const ref of readdirSync("skills/managing-enplace-config/references")) {
    expect(paths).toContain(`skills/managing-enplace-config/references/${ref}`);
  }
  if (process.platform !== "win32") expect(files.find((f) => f.path === "dist/cli.js")!.mode & 0o111).not.toBe(0);
});

test("bundled skill links resolve with no orphan reference files", () => {
  const skillRefs = readdirSync("skills/managing-enplace-config/references")
    .filter((f) => f.endsWith(".md"))
    .map((f) => join("skills/managing-enplace-config/references", f));
  const skillEntry = "skills/managing-enplace-config/SKILL.md";
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(skillEntry, "utf8"))?.[1] ?? "";
  expect(fm).toMatch(/^name:\s*managing-enplace-config$/m);
  expect(fm).toMatch(/^description:\s*\S+/m);

  for (const file of [skillEntry, ...skillRefs]) {
    for (const rel of relativeLinks(file)) {
      expect(existsSync(resolve(dirname(file), rel)), `${file} -> ${rel}`).toBe(true);
    }
  }

  const skillTargets = new Set(relativeLinks(skillEntry).map((rel) => resolve(dirname(skillEntry), rel)));
  for (const ref of skillRefs) {
    expect(skillTargets.has(resolve(ref)), `${skillEntry} links to ${ref}`).toBe(true);
  }
});

test("npm run package stamps a build version into the tarball and restores package.json", () => {
  const before = readFileSync("package.json", "utf8");
  const out = execFileSync("npm", ["run", "--silent", "package", "--", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", cwd: process.cwd(), shell: process.platform === "win32" });
  const parsed = JSON.parse(out);
  const { version, filename } = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0] as { version: string; filename: string };
  const base = JSON.parse(before).version;
  expect(version.startsWith(base)).toBe(true);
  expect(version.slice(base.length)).toMatch(/^(-dev\.\d+\.g[0-9a-f]{7}(\.dirty)?)?$/);
  expect(filename).toBe(`enplace-${version}.tgz`);
  expect(readFileSync("package.json", "utf8")).toBe(before);
});
