import { execFileSync } from "node:child_process";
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
