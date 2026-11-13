import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePolicy, pluginProvider } from "../src/policy/parse.js";

describe("A2 use_plugin accepts a plugin-provided skill outside the library", () => {
  const PLUGIN = `[external."plugin:org-skills"]
owner = "organization, managed settings"
agents = ["claude"]
scope = "everywhere"
provides = ["skill:org-skills:gh-stack"]
control = "none"
`;
  const rule = (item: string) => `[[rule]]\nuse_plugin = ["${item}"]\nto = { repos = "*" }\n`;

  it("accepts the plain skill id when a plugin external entry provides the qualified one", () => {
    const { policy, errors } = parsePolicy(`${PLUGIN}\n${rule("skill:gh-stack")}`, []);
    expect(errors).toEqual([]);
    expect(policy.rules).toEqual([expect.objectContaining({ verb: "use_plugin", items: ["skill:gh-stack"] })]);
    expect(pluginProvider(policy, "skill:gh-stack")).toBe("plugin:org-skills");
  });

  it("counts a plugin only for the agents it serves", () => {
    const { policy } = parsePolicy(`${PLUGIN}\n${rule("skill:gh-stack")}`, []);
    expect(pluginProvider(policy, "skill:gh-stack", "claude")).toBe("plugin:org-skills");
    expect(pluginProvider(policy, "skill:gh-stack", "codex")).toBeNull();
  });

  it("still accepts the qualified plugin id", () => {
    const { errors } = parsePolicy(`${PLUGIN}\n${rule("skill:org-skills:gh-stack")}`, []);
    expect(errors).toEqual([]);
  });

  it("refuses a use_plugin skill no plugin provides", () => {
    const { errors } = parsePolicy(`${PLUGIN}\n${rule("skill:gh-stack")}`, ["gh-stack"]);
    expect(errors).toEqual([]);
    const { errors: missing } = parsePolicy(rule("skill:gh-stack"), []);
    expect(missing.map((e) => e.message)).toEqual(["unknown skill skill:gh-stack"]);
    const other = parsePolicy(`${PLUGIN}\n${rule("skill:rpr")}`, []).errors;
    expect(other.map((e) => e.message)).toEqual(["unknown skill skill:rpr"]);
  });
});
