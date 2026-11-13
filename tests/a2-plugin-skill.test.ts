import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePolicy, pluginProvider } from "../src/policy/parse.js";
import { parsePolicyAt } from "../src/sources/catalog.js";
import { tempDir } from "./helpers/git.js";

describe("A2 use_plugin accepts a plugin-provided skill outside the library", () => {
  const PLUGIN = { "plugin:org-skills": { owner: "organization, managed settings", agents: ["claude"], scope: "everywhere", provides: ["skill:org-skills:gh-stack"], control: "none" } };
  const rule = (item: string) => `[[rule]]\nuse_plugin = ["${item}"]\nto = { repos = "*" }\n`;

  it("accepts the plain skill id when any device's inventory provides the qualified one", () => {
    const repo = tempDir();
    mkdirSync(join(repo, "devices"));
    writeFileSync(join(repo, "devices/ribosome.toml"), `[external."plugin:org-skills"]\nagents = ["claude"]\nprovides = ["skill:org-skills:gh-stack"]\n`);
    const { policy, errors } = parsePolicyAt(repo, rule("skill:gh-stack"));
    expect(errors).toEqual([]);
    expect(policy.rules).toEqual([expect.objectContaining({ verb: "use_plugin", items: ["skill:gh-stack"] })]);
    expect(pluginProvider(PLUGIN, "skill:gh-stack")).toBe("plugin:org-skills");
  });

  it("still accepts the qualified plugin id", () => {
    const { errors } = parsePolicy(rule("skill:org-skills:gh-stack"), [], {}, PLUGIN);
    expect(errors).toEqual([]);
  });

  it("refuses a use_plugin skill no plugin provides", () => {
    const { errors } = parsePolicy(rule("skill:gh-stack"), ["gh-stack"], {}, PLUGIN);
    expect(errors).toEqual([]);
    const { errors: missing } = parsePolicy(rule("skill:gh-stack"), []);
    expect(missing.map((e) => e.message)).toEqual(["unknown skill skill:gh-stack"]);
    const other = parsePolicy(rule("skill:rpr"), [], {}, PLUGIN).errors;
    expect(other.map((e) => e.message)).toEqual(["unknown skill skill:rpr"]);
  });
});
