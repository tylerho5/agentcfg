import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { codexMcpCodec, codexTrusted, codexPartHash, codexRawPartHash, readCodexRegion, repairCodexRegion, replaceCodexPart } from "../../src/agents/codex.js";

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

describe("codex managed part stamp", () => {
  const body = `[mcp_servers.ctx]\ncommand = "npx"\nargs = ["-y", "ctx"]`;
  const text = replaceCodexPart("", "mcp", body);

  it.each([
    ["reformatted args", () => text.replace('args = ["-y", "ctx"]', 'args = [ "-y","ctx" ]')],
    ["reordered keys", () => text.replace('[mcp_servers.ctx]\ncommand = "npx"\nargs', '[mcp_servers.ctx]\nargs').replace('args = ["-y", "ctx"]\n', 'args = ["-y", "ctx"]\ncommand = "npx"\n')],
    ["CRLF line endings", () => text.replace(/\n/g, "\r\n")],
  ])("a formatting-only change inside the part is not a hand edit (%s)", (_label, edit) => {
    const stamp = codexMcpCodec.stamp!(text);
    expect(stamp).toBeDefined();
    expect(codexMcpCodec.view(edit(), {}, stamp).edited).toBe(false);
    expect(codexMcpCodec.view(text.replace('"-y", "ctx"', '"-y", "ctx@2"'), {}, stamp).edited).toBe(true);
  });

  it("still recognises the raw stamp written before normalization", () => {
    const legacy = codexRawPartHash(readCodexRegion(text)["mcp"]!);
    expect(legacy).not.toBe(codexMcpCodec.stamp!(text));
    expect(codexMcpCodec.view(text, {}, legacy).edited).toBe(false);
  });
});

describe("codex region repair", () => {
  it("keeps the plugin tables agentcfg owns and moves the rest", () => {
    const own = replaceCodexPart("", "plugins", `[plugins."a@m"]\nenabled = false`);
    const added = own.replace(/^# agentcfg managed region end/m, `\n[marketplaces.m]\nsource = "o/r"\n\n[plugins."b@m"]\nenabled = true\n# agentcfg managed region end`);
    const fixed = repairCodexRegion(added, ["a@m"])!;
    expect(fixed.moved).toEqual(["[marketplaces.m]", '[plugins."b@m"]']);
    expect(fixed.text).toBe(`[marketplaces.m]\nsource = "o/r"\n\n[plugins."b@m"]\nenabled = true\n${own}`);
    expect(repairCodexRegion(fixed.text, ["a@m"])).toBeNull();
  });
});

describe("codex mcp region rewrite", () => {
  it("keeps an owned server held back this run while another server is written", () => {
    const text = replaceCodexPart("", "mcp", `[mcp_servers.held]\nurl = "https://h.example/mcp"\n\n[mcp_servers.other]\ncommand = "old"`);
    const next = codexMcpCodec.write(text, {
      desired: { other: { command: "new" } }, set: ["other"], remove: [], own: { held: "h1", other: "h2" },
    })!;
    expect(parse(next)).toMatchObject({ mcp_servers: { held: { url: "https://h.example/mcp" }, other: { command: "new" } } });
    const removed = codexMcpCodec.write(text, { desired: {}, set: [], remove: ["held"], own: { other: "h2" } })!;
    expect(Object.keys((parse(removed) as { mcp_servers: object }).mcp_servers)).toEqual(["other"]);
    const released = codexMcpCodec.write(text, { desired: {}, set: [], remove: [], own: { held: "h1", other: "h2" }, release: ["held"] })!;
    expect(readCodexRegion(released).mcp).not.toContain("held");
    expect(parse(released)).toMatchObject({ mcp_servers: { held: { url: "https://h.example/mcp" } } });
  });
});

describe("codexMcpCodec strip", () => {
  const text = [
    '[mcp_servers.maestro]', 'url = "https://maestro.example.com/mcp"', '',
    '[mcp_servers.maestro.env]', 'TOKEN = "x"', '',
    '[mcp_servers.keep]', 'command = "keep"', '',
    '# agentcfg managed region begin', '# agentcfg part: mcp', '[mcp_servers.replit]', 'url = "https://replit.example.com/mcp"', '# agentcfg managed region end', '',
  ].join("\n");

  it("removes a table outside the region with its subtables and keeps everything else", () => {
    const next = codexMcpCodec.write(text, { desired: {}, set: [], remove: [], own: { replit: "h" }, strip: ["maestro"] })!;
    expect(parse(next)).toEqual({ mcp_servers: { keep: { command: "keep" }, replit: { url: "https://replit.example.com/mcp" } } });
    expect(readCodexRegion(next).mcp).toBe(readCodexRegion(text).mcp);
  });

  it("refuses a definition it cannot cut out as a table", () => {
    const inline = 'mcp_servers = { maestro = { url = "https://maestro.example.com/mcp" } }\n';
    expect(() => codexMcpCodec.write(inline, { desired: {}, set: [], remove: [], own: {}, strip: ["maestro"] })).toThrow(/cannot remove/);
  });
});

describe("codexTrusted", () => {
  it("matches a Windows project key in another case and with other slashes", () => {
    const config = "[projects.'c:\\users\\me\\code\\app']\ntrust_level = \"trusted\"\n";
    expect(codexTrusted(config, "C:\\Users\\Me\\code\\app")).toBe(true);
    expect(codexTrusted(config, "C:/Users/Me/code/app/")).toBe(true);
    expect(codexTrusted(config, "C:\\Users\\Me\\code\\other")).toBe(false);
  });

  it("keeps POSIX project keys case-sensitive", () => {
    const config = '[projects."/home/me/App"]\ntrust_level = "trusted"\n';
    expect(codexTrusted(config, "/home/me/App")).toBe(true);
    expect(codexTrusted(config, "/home/me/app")).toBe(false);
  });
});
