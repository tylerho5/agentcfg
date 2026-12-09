import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";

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

test("README and docs links resolve with no orphan doc guides", () => {
  const docFiles = readdirSync("docs").filter((f) => f.endsWith(".md")).map((f) => join("docs", f));

  for (const file of ["README.md", ...docFiles]) {
    for (const rel of relativeLinks(file)) {
      expect(existsSync(resolve(dirname(file), rel)), `${file} -> ${rel}`).toBe(true);
    }
  }

  const readmeTargets = new Set(relativeLinks("README.md").map((rel) => resolve(rel)));
  for (const doc of docFiles) {
    if (doc === join("docs", "README.md")) continue;
    expect(readmeTargets.has(resolve(doc)), `README.md links to ${doc}`).toBe(true);
  }
});
