import { afterEach, describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { run } from "../src/cli.js";
import { git } from "./helpers/git.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
const cmd = (...argv: string[]) => run(argv, fx.deps);
const BILLING = "github.com/acme/billing-worker";

interface Out {
  status: string;
  changed: { operation: string; summary: string; entry?: { before: string | null; after: string | null } }[];
  effect: { item: string; layer: string; before: string; after: string; state: string }[];
  needs_you: { reason_code: string; action: string }[];
  unchanged: { reason_code: string; reason: string }[];
  next: string[];
}
const json = (text: string) => JSON.parse(text) as Out;
const head = () => git(fx.bare, "rev-parse", "main");
const mcpTable = (name: string) => (parse(fx.remotePolicy()) as { mcp: Record<string, Record<string, unknown>> }).mcp[name];

afterEach(() => fx?.restore());

describe("mcp set on a new server", () => {
  it("defines a command server with the reach give would set", async () => {
    fx = setupCli(BASE_POLICY);
    const r = await cmd("mcp", "set", "ctx", "--agent", "pi", "--repo", "billing-worker", "--env", "CTX_API_KEY", "--json", "--", "npx", "-y", "@scope/ctx-mcp");
    expect(r.code).toBeLessThan(2);
    const out = json(r.stdout);
    expect(out.status).toBe("applied");
    expect(out.changed[0]!.entry).toEqual({
      before: null,
      after: `[mcp.ctx]\ncommand = "npx"\nargs = ["-y", "@scope/ctx-mcp"]\nenv = ["CTX_API_KEY"]\nagents = ["pi"]\nrepos = ["${BILLING}"]`,
    });
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:ctx", layer: "definition", before: "absent", after: "defined" }));
    expect(out.effect).toContainEqual(expect.objectContaining({ item: "mcp:ctx", layer: "policy", before: "unselected", after: "given" }));
    expect(mcpTable("ctx")).toEqual({ command: "npx", args: ["-y", "@scope/ctx-mcp"], env: ["CTX_API_KEY"], agents: ["pi"], repos: [BILLING] });
    expect(mcpTable("datadog")).toBeDefined();
  });

  it("defines a url server, and an oauth flag or --oauth alone writes the oauth table", async () => {
    fx = setupCli(BASE_POLICY);
    const flags = ["--agent", "claude", "--repo", "billing-worker", "--yes"];
    expect((await cmd("mcp", "set", "slack", "--url", "https://mcp.example.com/slack", "--client-id", "abc", "--callback-port", "3118", "--scope", "read", "--scope", "write", "--client-secret", "SLACK_CLIENT_SECRET", ...flags)).code).toBeLessThan(2);
    expect((await cmd("mcp", "set", "notion", "--url", "https://mcp.example.com/notion", "--oauth", ...flags)).code).toBeLessThan(2);
    expect(fx.remotePolicy()).toContain('oauth = { client_id = "abc", callback_port = 3118, scopes = ["read", "write"], client_secret = "SLACK_CLIENT_SECRET" }');
    expect(fx.remotePolicy()).toMatch(/url = "https:\/\/mcp.example.com\/notion"\noauth = \{\}\nagents = \["claude"\]/);
    expect(mcpTable("notion")).toEqual({ url: "https://mcp.example.com/notion", oauth: {}, agents: ["claude"], repos: [BILLING] });
  });

  it("is a plan for a server that reaches every agent and scope, and --yes writes the entry with no reach keys", async () => {
    fx = setupCli(BASE_POLICY);
    const before = head();
    const dry = await cmd("mcp", "set", "wide", "--dry-run", "--json", "--", "npx", "-y", "wide-mcp");
    expect(dry.code).toBe(2);
    expect(json(dry.stdout).status).toBe("planned");
    expect(json(dry.stdout).next).toContain("enplace mcp set wide --json --yes -- npx -y wide-mcp");
    const plan = await cmd("mcp", "set", "wide", "--", "npx", "-y", "wide-mcp");
    expect(plan.code).toBe(2);
    expect(plan.stdout).toContain("enplace mcp set wide --yes -- npx -y wide-mcp");
    expect(head()).toBe(before);

    // the confirmation flag goes before --, where it is read as a flag and not as a server argument
    const done = await cmd("mcp", "set", "wide", "--yes", "--", "npx", "-y", "wide-mcp");
    expect(done.code).toBeLessThan(2);
    expect(mcpTable("wide")).toEqual({ command: "npx", args: ["-y", "wide-mcp"] });
    expect(fx.remotePolicy()).not.toContain("--yes");
  });

  it("refuses a sensitive server that has no repo", async () => {
    fx = setupCli(BASE_POLICY);
    const before = head();
    const r = await cmd("mcp", "set", "vault", "--sensitive", "--agent", "pi", "--json", "--", "vault-mcp");
    expect(r.code).toBe(2);
    expect(json(r.stdout).needs_you[0]!.reason_code).toBe("sensitive_everywhere");
    expect(head()).toBe(before);
  });
});

describe("mcp set on an existing server", () => {
  const POLICY = `[mcp.srv]
command = "old-cmd"
args    = ["a"]
agents  = ["pi"]
repos   = ["billing"]
skills  = ["pr"]

[mcp.srv.native.pi]
# keep this comment
directTools = "search"

${BASE_POLICY}`;

  it("changes only the named definition fields and keeps reach, skills and native tables as written", async () => {
    fx = setupCli(POLICY);
    const r = await cmd("mcp", "set", "srv", "--env", "SRV_TOKEN", "--json", "--", "new-cmd", "b", "c");
    expect(r.code).toBeLessThan(2);
    const out = json(r.stdout);
    expect(out.status).toBe("applied");
    expect(out.changed[0]!.summary).toBe("Changed command, args and env of mcp:srv");
    expect(out.changed[0]!.entry!.before).toContain('command = "old-cmd"');
    expect(out.changed[0]!.entry!.after).toContain('command = "new-cmd"');
    const text = fx.remotePolicy();
    expect(text).toContain(`[mcp.srv]
command = "new-cmd"
args    = ["b", "c"]
env     = ["SRV_TOKEN"]
agents  = ["pi"]
repos   = ["billing"]
skills  = ["pr"]

[mcp.srv.native.pi]
# keep this comment
directTools = "search"
`);
    expect(mcpTable("datadog")).toBeDefined();
  });

  it("leaves a definition field the flags do not name, and is no change when nothing differs", async () => {
    fx = setupCli(POLICY);
    expect((await cmd("mcp", "set", "srv", "--sensitive", "--yes")).code).toBeLessThan(2);
    expect(mcpTable("srv")).toEqual(expect.objectContaining({ command: "old-cmd", args: ["a"], sensitive: true, agents: ["pi"] }));
    const before = head();
    const again = await cmd("mcp", "set", "srv", "--sensitive", "--yes", "--json");
    expect(json(again.stdout).status).toBe("no_change");
    expect(head()).toBe(before);
  });

  it("is no change for an oauth table whose keys are written in another order, and keeps that table", async () => {
    const policy = `[mcp.srv]
url    = "https://mcp.example.com/srv"
agents = ["pi"]
repos  = ["billing"]

[mcp.srv.oauth]
# registered in the vendor console
client_id     = "abc"
callback_port = 3118
scopes        = ["read"]

${BASE_POLICY}`;
    fx = setupCli(policy);
    const before = head();
    const r = await cmd("mcp", "set", "srv", "--client-id", "abc", "--json");
    expect(json(r.stdout).status).toBe("no_change");
    expect(head()).toBe(before);
    expect(fx.remotePolicy()).toContain("# registered in the vendor console");
  });

  it("switches between command and url form and clears the other form's fields", async () => {
    fx = setupCli(POLICY);
    expect((await cmd("mcp", "set", "srv", "--url", "https://mcp.example.com/srv", "--client-id", "abc")).code).toBeLessThan(2);
    expect(mcpTable("srv")).toEqual({
      url: "https://mcp.example.com/srv", oauth: { client_id: "abc" }, agents: ["pi"], repos: ["billing"], skills: ["pr"],
      native: { pi: { directTools: "search" } },
    });
    expect((await cmd("mcp", "set", "srv", "--", "back-cmd")).code).toBeLessThan(2);
    expect(mcpTable("srv")).toEqual({ command: "back-cmd", agents: ["pi"], repos: ["billing"], skills: ["pr"], native: { pi: { directTools: "search" } } });
  });

  it("refuses --agent and --repo and points at give, only and deny", async () => {
    fx = setupCli(POLICY);
    const before = head();
    const r = await cmd("mcp", "set", "srv", "--agent", "claude", "--json", "--", "x");
    expect(r.code).toBe(2);
    const out = json(r.stdout);
    expect(out.needs_you[0]!.reason_code).toBe("mcp_reach_flags");
    expect(out.next[0]).toContain("enplace give mcp:srv");
    expect(head()).toBe(before);
  });
});

describe("mcp set and credentials", () => {
  it.each([
    ["an argument", ["--", "npx", "srv", "--api-key=hunter2hunter2"]],
    ["the url", ["--url", "https://user:hunter2hunter2@mcp.example.com/mcp"]],
    ["the url query", ["--url", "https://mcp.example.com/mcp?token=hunter2hunter2"]],
    ["an env name", ["--env", "API_KEY=hunter2hunter2", "--", "npx", "srv"]],
    ["the client secret", ["--url", "https://mcp.example.com/mcp", "--client-secret", "hunter2 hunter2"]],
  ])("refuses a value in %s and writes nothing", async (_where, rest) => {
    fx = setupCli(BASE_POLICY);
    const before = head();
    const r = await cmd("mcp", "set", "bad", "--agent", "pi", "--repo", "billing-worker", "--json", ...rest);
    expect(r.code).toBe(2);
    expect(json(r.stdout).needs_you[0]!.reason_code).toBe("policy_invalid");
    expect(r.stdout + r.stderr).not.toContain("hunter2");
    expect(head()).toBe(before);
    expect(fx.policy()).not.toContain("mcp.bad");
  });
});

describe("give on a server that is not defined", () => {
  it("points at mcp set", async () => {
    fx = setupCli(BASE_POLICY);
    const r = await cmd("give", "mcp:brand-new", "--agent", "pi", "--json");
    expect(r.code).toBe(2);
    expect(json(r.stdout).next[0]).toContain("enplace mcp set brand-new");
  });
});
