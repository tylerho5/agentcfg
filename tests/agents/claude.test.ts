import { describe, expect, it } from "vitest";
import { readClaudeMcp } from "../../src/agents/claude.js";

const doc = JSON.stringify({ projects: { "C:/Users/Tyler Ho/code/a": { mcpServers: { m: { url: "u" } } } } });

describe("readClaudeMcp", () => {
  it.each([
    ["win32", "c:\\Users\\Tyler Ho\\code\\a", { m: { url: "u" } }],
    ["darwin", "c:\\Users\\Tyler Ho\\code\\a", null],
  ] as const)("on %s matches project keys by platform rules", (platform, project, expected) => {
    expect(readClaudeMcp(doc, project, platform)).toEqual(expected);
  });
});
