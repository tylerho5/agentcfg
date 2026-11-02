import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { codexPartHash, readCodexRegion, replaceCodexPart } from "../../src/agents/codex.js";

const skills = `[[skills.config]]\npath = "/a b/SKILL.md"\nenabled = false\n`;

describe("codex managed region", () => {
  it("appends one region and keeps every byte outside it", () => {
    const user = `model = "x"\n\n[mcp_servers.mine]\ncommand = "c"`;
    const next = replaceCodexPart(user, "skills-config", skills);
    expect(next.startsWith(`${user}\n`)).toBe(true);
    expect(readCodexRegion(next)).toEqual({ "skills-config": skills.trimEnd() });
    expect(parse(next)).toMatchObject({ model: "x", skills: { config: [{ path: "/a b/SKILL.md", enabled: false }] } });
    const after = `${next}\n[extra]\nk = 1\n`;
    const again = replaceCodexPart(after, "skills-config", skills.replace("a b", "c"));
    expect(again.endsWith("\n[extra]\nk = 1\n")).toBe(true);
    expect(again.split("managed region begin").length).toBe(2);
  });

  it("replaces one part and leaves the others", () => {
    let t = replaceCodexPart("", "skills-config", skills);
    t = replaceCodexPart(t, "mcp", `[mcp_servers.x]\ncommand = "x"\n`);
    t = replaceCodexPart(t, "skills-config", `[[skills.config]]\npath = "/z/SKILL.md"\nenabled = false\n`);
    expect(Object.keys(readCodexRegion(t))).toEqual(["skills-config", "mcp"]);
    expect(readCodexRegion(t)["mcp"]).toContain("mcp_servers.x");
    expect(codexPartHash(readCodexRegion(t)["skills-config"]!)).not.toBe(codexPartHash(skills));
  });

  it("an empty body removes the part, and the last part removes the region", () => {
    const user = "a = 1\n";
    const t = replaceCodexPart(user, "skills-config", skills);
    expect(replaceCodexPart(t, "skills-config", "")).toBe(user);
  });

  it("refuses a result that is not valid TOML", () => {
    expect(() => replaceCodexPart(`[skills]\nconfig = []\n`, "skills-config", skills)).toThrow(/TOML/);
  });
});
