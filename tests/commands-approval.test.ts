import { expect, it } from "vitest";
import { planDigest } from "../src/commands/approval.js";
import { everywhere } from "../src/policy/reach.js";
import { emptyPolicy, type Policy } from "../src/policy/types.js";

const policy = (search: Record<string, unknown>): Policy => ({
  ...emptyPolicy(),
  mcp: { search: search as Policy["mcp"][string], notes: { command: "notes-server" } },
  reach: { "mcp:search": everywhere(), "mcp:notes": everywhere() },
});
const digest = (p: Policy) => planDigest(["give", "mcp:search"], [], p, ["mcp:search"]);

it("binds the whole definition of a server the change touches, in any key order, and nothing else", () => {
  const base = digest(policy({ command: "search-server", args: ["--fast"] }));
  expect(digest(policy({ args: ["--fast"], command: "search-server" }))).toBe(base);
  expect(digest(policy({ command: "other-server", args: ["--fast"] }))).not.toBe(base);
  expect(digest(policy({ url: "https://search.example.com/mcp" }))).not.toBe(base);

  const unrelated = policy({ command: "search-server", args: ["--fast"] });
  unrelated.mcp.notes = { command: "notes-server-v2" };
  expect(digest(unrelated)).toBe(base);
});
