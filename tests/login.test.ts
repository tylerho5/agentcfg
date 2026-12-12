import { afterEach, expect, it } from "vitest";
import { loginCommand, type LoginIo } from "../src/commands/login.js";
import { BASE_POLICY, setupCli, type Fixture } from "./helpers/cli-fixture.js";

let fx: Fixture;
afterEach(() => fx?.restore());

const POLICY = `${BASE_POLICY}
[mcp.asana]
url   = "https://mcp.asana.com/v2/mcp"
oauth = { client_id = "1219", callback_port = 8080 }
agents = { except = ["pi"] }
`;

function fake(fail: string[] = []) {
  const calls: string[][] = [];
  const io: LoginIo = {
    interactive: async (cmd, args) => (calls.push([cmd, ...args]), fail.includes(cmd) ? 1 : 0),
    piAuth: async (server) => (calls.push(["pi-rpc", server]), !fail.includes("pi")),
  };
  return { io, calls };
}

const inv = (dryRun = false) => ({ argv: [], flags: { json: false, dryRun, yes: false }, deps: fx.deps }) as never;

it("signs in each agent the server is given to, with each agent's own command", async () => {
  fx = setupCli(POLICY);
  const { io, calls } = fake();
  const r = await loginCommand(inv(), "asana", { noBrowser: true }, io);
  expect(calls).toEqual([
    ["claude", "mcp", "login", "asana", "--no-browser"],
    ["codex", "mcp", "login", "asana", "--no-browser", "-c", "mcp_oauth_callback_url=http://localhost:8080/callback"],
  ]);
  expect(r.status).toBe("applied");
  expect(r.effect.map((e) => [e.agent, e.after])).toEqual([["claude", "signed in"], ["codex", "signed in"]]);
});

it("runs Pi through its RPC sign-in and reports an agent whose sign-in failed", async () => {
  fx = setupCli(POLICY.replace('agents = { except = ["pi"] }\n', ""));
  const { io, calls } = fake(["codex"]);
  const r = await loginCommand(inv(), "mcp:asana", {}, io);
  expect(calls.map((c) => c[0])).toEqual(["claude", "codex", "pi-rpc"]);
  expect(r.status).toBe("refused");
  expect(r.needsYou.map((n) => n.reason_code)).toEqual(["login_failed"]);
});

it("does not sign in an agent the server is not given to", async () => {
  fx = setupCli(POLICY);
  const { io, calls } = fake();
  const r = await loginCommand(inv(), "asana", { agent: ["pi"] }, io);
  expect(calls).toEqual([]);
  expect(r.unchanged.map((u) => u.reason_code)).toEqual(["login_not_given"]);
});

it("plans the sign-ins without running any under --dry-run", async () => {
  fx = setupCli(POLICY.replace('agents = { except = ["pi"] }\n', ""));
  const { io, calls } = fake();
  const r = await loginCommand(inv(true), "asana", { agent: ["codex", "pi"], noBrowser: true }, io);
  expect(calls).toEqual([]);
  expect(r.status).toBe("planned");
  expect(r.effect.map((e) => [e.agent, e.state])).toEqual([["codex", "planned"], ["pi", "planned"]]);
  expect(r.next).toEqual(["Run enplace login asana --agent codex --agent pi --no-browser without --dry-run to sign in"]);
});
