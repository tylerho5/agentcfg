import { describe, expect, it } from "vitest";
import { mergeExclude } from "../src/gitexclude.js";

const M = "agentcfg";
const BEGIN = `# ${M} managed begin\n`;
const END = `# ${M} managed end\n`;

describe("mergeExclude", () => {
  it("keeps user lines byte-for-byte and replaces only the marked block", () => {
    const user = "# mine\r\n/build/\r\n";
    const first = mergeExclude(user, ["/.pi/skills/a"], M);
    expect(first.startsWith(user)).toBe(true);
    expect(first).toContain(`${BEGIN}/.pi/skills/a\n${END}`);

    const withTail = first + "/after\n";
    const second = mergeExclude(withTail, ["/.pi/skills/b", "/.pi/skills/a"], M);
    expect(second).toBe(`${user}${BEGIN}/.pi/skills/a\n/.pi/skills/b\n${END}/after\n`);
  });

  it("is idempotent", () => {
    const once = mergeExclude("x\n", ["/a", "/b"], M);
    expect(mergeExclude(once, ["/b", "/a"], M)).toBe(once);
  });

  it.each([
    ["", ""],
    ["# user bytes without newline", "# user bytes without newline"],
    ["# local\r\n/build/\r\n", "# local\r\n/build/\r\n"],
  ])("removes the block and restores %j", (original, expected) => {
    const added = mergeExclude(original, ["/a"], M);
    expect(mergeExclude(added, [], M)).toBe(expected);
  });

  it("replaces a CRLF block in place without adding a second one", () => {
    const crlf = "# mine\r\n# agentcfg managed begin\r\n/a\r\n# agentcfg managed end\r\n/after\r\n";
    expect(mergeExclude(crlf, ["/b"], M)).toBe(
      "# mine\r\n# agentcfg managed begin\r\n/b\r\n# agentcfg managed end\r\n/after\r\n",
    );
    expect(mergeExclude(crlf, [], M)).toBe("# mine\r\n/after\r\n");
  });

  it("leaves content alone when there is no block and nothing to add", () => {
    expect(mergeExclude("x", [], M)).toBe("x");
  });

  it("throws on a malformed block", () => {
    expect(() => mergeExclude(BEGIN + "/a\n", ["/b"], M)).toThrow(/malformed/);
  });
});
