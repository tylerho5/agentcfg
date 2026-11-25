import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { repoChoice } from "../../src/policy/resolve.js";

// The CHOICE lines printed by lean/Model/PolicyResolution.lean. Regenerate the JSON from the lean folder with
// `lake env lean Model/PolicyResolution.lean | sed -n 's/^CHOICE //p'`.

interface Vector {
  name: string;
  policy: string;
  item: string;
  agent: string;
  repo: string;
  choice: "subscribe" | "override" | "disable" | "none";
}

const vectors: Vector[] = readFileSync(new URL("./choice-vectors.json", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Vector);

describe("repoChoice agrees with the PolicyResolution choice vectors", () => {
  it.each(vectors)("$name", ({ policy, item, agent, repo, choice }) => {
    const { policy: parsed, errors } = parsePolicy(policy, ["itA", "itB"]);
    expect(errors).toEqual([]);
    expect(repoChoice(parsed, item, agent, repo, true) ?? "none").toBe(choice);
  });
});
