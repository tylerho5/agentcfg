import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePolicy, pluginProvider } from "../src/policy/parse.js";
import { parsePolicyAt } from "../src/sources/catalog.js";
import { tempDir } from "./helpers/git.js";

describe("A2 use_plugin accepts a plugin-provided skill outside the library", () => {
  const PLUGIN = { "plugin:org-skills": { owner: "organization, managed settings", agents: ["claude"], scope: "everywhere", provides: ["skill:org-skills:executing-plans"], control: "none" } };
  const rule = (item: string) => `[[rule]]\nuse_plugin = ["${item}"]\nto = { repos = "*" }\n`;

  it("accepts the plain skill id when any device's inventory provides the qualified one", () => {
    const repo = tempDir();
    mkdirSync(join(repo, "devices"));
    writeFileSync(join(repo, "devices/workstation.toml"), `[external."plugin:org-skills"]\nagents = ["claude"]\nprovides = ["skill:org-skills:executing-plans"]\n`);
    const { policy, errors } = parsePolicyAt(repo, rule("skill:executing-plans"));
    expect(errors).toEqual([]);
    expect(policy.rules).toEqual([expect.objectContaining({ verb: "use_plugin", items: ["skill:executing-plans"] })]);
    expect(pluginProvider(PLUGIN, "skill:executing-plans")).toBe("plugin:org-skills");
  });

  it("still accepts the qualified plugin id", () => {
    const { errors } = parsePolicy(rule("skill:org-skills:executing-plans"), [], {}, PLUGIN);
    expect(errors).toEqual([]);
  });

  it("refuses a use_plugin skill no plugin provides", () => {
    const { errors } = parsePolicy(rule("skill:executing-plans"), ["executing-plans"], {}, PLUGIN);
    expect(errors).toEqual([]);
    const { errors: missing } = parsePolicy(rule("skill:executing-plans"), []);
    expect(missing.map((e) => e.message)).toEqual(["unknown skill skill:executing-plans"]);
    const other = parsePolicy(rule("skill:to-spec"), [], {}, PLUGIN).errors;
    expect(other.map((e) => e.message)).toEqual(["unknown skill skill:to-spec"]);
  });
});
