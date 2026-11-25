import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "../src/cli.js";
import { setupCli, writeSkill } from "./helpers/cli-fixture.js";

const POLICY = `[groups]
billing = ["github.com/acme/billing-worker"]

[skills]
pr  = { repo_copy = { agents = ["pi"], repos = ["billing"] } }
to-spec = { agents = ["claude"] }
`;

it("explain names the repo choice for each agent where the repo ships the skill", async () => {
  const fx = setupCli(POLICY);
  try {
    for (const s of ["pr", "to-spec", "grill-with-docs"]) writeSkill(join(fx.billing, ".agents/skills"), s);
    const why = async (item: string, agent: string) => (await run(["explain", item, "--agent", agent, "--repo", fx.billing], fx.deps)).stdout;
    expect(await why("skill:pr", "pi")).toMatch(/ships its own pr, and Pi uses the repo's copy there \(subscribe\)/);
    expect(await why("skill:pr", "codex")).toMatch(/ships its own pr, and Codex uses yours there and the repo's is hidden \(override\)/);
    expect(await why("skill:to-spec", "codex")).toMatch(/ships its own to-spec, and it is off for Codex there, the repo's copy too \(disable\)/);
    expect(await why("skill:grill-with-docs", "pi")).toMatch(/ships its own grill-with-docs, and Pi uses it as the repo ships it, since no entry names it \(none\)/);
    // Claude reads .claude/skills, where the repo ships nothing.
    expect(await why("skill:pr", "claude")).not.toMatch(/ships its own/);
  } finally {
    fx.restore();
  }
});
