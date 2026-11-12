import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addRule } from "../../src/policy/edit.js";
import { ensurePinTree, fetchSource } from "../../src/sources/cache.js";
import { parsePolicyAt, sourceCatalog, sourceSkillNames } from "../../src/sources/catalog.js";
import { tempDir } from "../helpers/git.js";
import { makeUpstream } from "../helpers/upstream.js";

const ENV_KEYS = ["HOME", "USERPROFILE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const home = tempDir();
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const FILES = { "skills/grilling/SKILL.md": "g", "skills/cat/tdd/SKILL.md": "t" };
const policyFor = (url: string, pin: string) =>
  `[sources.matt]\nrepo = ${JSON.stringify(url)}\npin = "${pin}"\n\n[targets]\neverywhere = { repos = "*" }\n`;

it("reads source skill names from the pinned tree and null before it exists", async () => {
  const up = makeUpstream(FILES);
  const pin = up.head();
  const lib = tempDir();
  const text = addRule(policyFor(up.url, pin), { verb: "deny", items: ["skill:tdd"], to: "everywhere" }).text;

  const before = parsePolicyAt(lib, text);
  expect(before.errors).toEqual([]);
  expect(before.policy.sources.matt!.skills).toBeNull();
  expect(sourceCatalog(before.policy).matt!.tree).toBeNull();

  expect((await fetchSource("matt", up.url)).state).toBe("ok");
  await ensurePinTree("matt", pin);

  const after = parsePolicyAt(lib, text);
  expect(after.errors).toEqual([]);
  expect([...(after.policy.sources.matt!.skills ?? [])].sort()).toEqual(["grilling", "tdd"]);
  expect(sourceSkillNames(text)).toEqual({ matt: expect.arrayContaining(["grilling", "tdd"]) });
  expect([...sourceCatalog(after.policy).matt!.skills.keys()].sort()).toEqual(["grilling", "tdd"]);

  const typo = parsePolicyAt(lib, addRule(policyFor(up.url, pin), { verb: "deny", items: ["skill:ghost"], to: "everywhere" }).text);
  expect(typo.errors.map((e) => e.message).join()).toContain("unknown skill");
});
