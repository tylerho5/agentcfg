import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePolicy } from "../../src/policy/parse.js";
import { effective, explain } from "../../src/policy/resolve.js";

// The differential vectors printed by lean/Model/PolicyResolution.lean. Regenerate the JSON from the lean folder with
// `lake env lean Model/PolicyResolution.lean | sed -n 's/^VECTOR //p'`.

interface Vector {
  name: string;
  policy: string;
  item: string;
  agent: string;
  repo: string | null;
  state: "on" | "off" | "observed";
}

const vectors: Vector[] = readFileSync(new URL("./resolution-vectors.json", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Vector);

describe("the resolver agrees with the PolicyResolution vectors", () => {
  it.each(vectors)("$name", ({ policy, item, agent, repo, state }) => {
    const { policy: parsed, errors } = parsePolicy(policy, ["itA", "itB"]);
    expect(errors).toEqual([]);
    const e = explain(parsed, item, agent, repo);
    const eff = effective(parsed, agent, repo);
    const [kind, name] = item.split(":") as [string, string];
    if (kind === "plugin") {
      expect(e.observed ?? false).toBe(state === "observed");
      expect(eff.plugins.on.includes(name)).toBe(state === "on");
      expect(eff.plugins.off.includes(name)).toBe(state === "off");
    } else {
      expect(eff.skills.includes(name)).toBe(state === "on");
    }
    expect(e.visible).toBe(state === "on");
  });

  it("reports a retired skill as retired", () => {
    const { policy } = parsePolicy(vectors.find((v) => v.name === "retired")!.policy, ["itA"]);
    expect(explain(policy, "skill:itA", "a0", null).retired).toBe(true);
  });
});
