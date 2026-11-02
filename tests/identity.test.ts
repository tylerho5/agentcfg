import { describe, expect, it, beforeEach } from "vitest";
import { normalizeRemote, repoIdentity, repoMatches } from "../src/identity.js";
import { initRepo, tempDir } from "./helpers/git.js";

const ids = "github.com/o/r";
describe("normalizeRemote", () => {
  it.each([
    ["git@github.com:o/r.git", ids],
    ["https://github.com/o/r", ids],
    ["https://github.com/o/r.git", ids],
    ["https://github.com/o/r/", ids],
    ["ssh://git@github.com/o/r.git", ids],
    ["ssh://git@github.com:2222/o/r.git", "github.com:2222/o/r"],
    ["https://user:tok@GitHub.COM/o/r.git", ids],
    ["git@GITHUB.com:o/r", ids],
    ["  https://github.com/o/r.git  ", ids],
    ["git@gitlab.com:g/sub/r.git", "gitlab.com/g/sub/r"],
  ])("%s", (url, expected) => {
    expect(normalizeRemote(url)).toBe(expected);
  });

  it("keeps owner and repo case", () => {
    expect(normalizeRemote("https://GitHub.com/Org/Repo.git")).toBe("github.com/Org/Repo");
  });
});

describe("repoIdentity", () => {
  it("ignores upstream when origin exists", async () => {
    const dir = initRepo({
      upstream: "git@github.com:upstream-org/billing-worker.git",
      origin: "https://github.com/acme/billing-worker.git",
    });
    expect(await repoIdentity(dir)).toBe("github.com/acme/billing-worker");
  });

  it("is null without origin, even with upstream", async () => {
    const dir = initRepo({ upstream: "git@github.com:o/r.git" });
    expect(await repoIdentity(dir)).toBeNull();
  });

  it("is null outside a git repo", async () => {
    expect(await repoIdentity(tempDir())).toBeNull();
  });
});

describe("repoMatches", () => {
  let id: string;
  beforeEach(() => {
    id = "github.com/acme/billing-worker";
  });
  it.each([
    ["*", true],
    ["github.com/acme/*", true],
    ["GitHub.com/acme/billing-worker", true],
    ["git@github.com:acme/billing-worker.git", true],
    ["github.com/other/*", false],
    ["github.com/acme", false],
  ])("%s -> %s", (pattern, expected) => {
    expect(repoMatches(pattern, id)).toBe(expected);
  });

  it("matches a null identity only with *", () => {
    expect(repoMatches("*", null)).toBe(true);
    expect(repoMatches("github.com/*", null)).toBe(false);
  });
});
