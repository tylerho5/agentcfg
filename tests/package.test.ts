import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const ALLOWED = ["dist/", "skills/", "README.md", "LICENSE", "package.json"];

test("npm pack contains only the published files", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", cwd: process.cwd(), shell: process.platform === "win32" });
  const parsed = JSON.parse(out);
  const files: { path: string; mode: number }[] = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]).files;
  const paths = files.map((f) => f.path);
  expect(paths.filter((p) => !ALLOWED.some((a) => p.startsWith(a)))).toEqual([]);
  expect(paths).toContain("dist/cli.js");
  expect(paths).toContain("skills/managing-agent-config/SKILL.md");
  if (process.platform !== "win32") expect(files.find((f) => f.path === "dist/cli.js")!.mode & 0o111).not.toBe(0);
});

test("npm run package stamps a build version into the tarball and restores package.json", () => {
  const before = readFileSync("package.json", "utf8");
  const out = execFileSync("npm", ["run", "--silent", "package", "--", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", cwd: process.cwd(), shell: process.platform === "win32" });
  const parsed = JSON.parse(out);
  const { version, filename } = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0] as { version: string; filename: string };
  const base = JSON.parse(before).version;
  expect(version.startsWith(base)).toBe(true);
  expect(version.slice(base.length)).toMatch(/^(-dev\.\d+\.g[0-9a-f]{7}(\.dirty)?)?$/);
  expect(filename).toBe(`agentcfg-${version}.tgz`);
  expect(readFileSync("package.json", "utf8")).toBe(before);
});
