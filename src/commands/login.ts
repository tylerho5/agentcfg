import { spawn, type StdioOptions } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { NAME } from "../name.js";
import { agentLabel, type Effect, type Result } from "../output.js";
import { explain } from "../policy/resolve.js";
import type { McpDef } from "../policy/types.js";
import { expandHome } from "../device.js";
import { loadState } from "../state.js";
import { sync } from "../sync.js";
import { MCP_FORMATS, mcpLocation, removedAt } from "../surfaces.js";
import { checkAgents, checkItem, listText, loadWorkspace, note, result, usage, type Invocation, type Workspace } from "./common.js";

export interface LoginIo {
  // Runs a command attached to this terminal and resolves with its exit code.
  interactive: (cmd: string, args: string[]) => Promise<number>;
  // Runs Pi's /mcp-auth for one server and resolves true when it reports success.
  piAuth: (server: string) => Promise<boolean>;
}

type Step = { kind: "command"; cmd: string; args: string[] } | { kind: "pi" };

interface LoginOptions {
  noBrowser: boolean;
}

// One entry per agent that can sign in to an MCP server from a shell.
const LOGINS: Record<string, (name: string, def: McpDef, o: LoginOptions) => Step> = {
  claude: (name, _def, o) => ({ kind: "command", cmd: "claude", args: ["mcp", "login", name, ...(o.noBrowser ? ["--no-browser"] : [])] }),
  // Codex ignores a per-server callback URL and sends 127.0.0.1 unless the global one is set for this login.
  codex: (name, def, o) => ({
    kind: "command", cmd: "codex",
    args: [
      "mcp", "login", name, ...(o.noBrowser ? ["--no-browser"] : []),
      ...(def.oauth?.callback_port ? ["-c", `mcp_oauth_callback_url=http://localhost:${def.oauth.callback_port}/callback`] : []),
    ],
  }),
  pi: () => ({ kind: "pi" }),
};

const isWorkspace = (w: Workspace | Result): w is Workspace => "policy" in w;

// Brings back a server an agent removed on this device: drops the removal record, then syncs so render writes it again.
export async function restoreCommand(inv: Invocation, server: string, f: { agent?: string[] }): Promise<Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const item = server.startsWith("mcp:") ? server : `mcp:${server}`;
  const bad = checkItem(ws, item) ?? checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const kinds = f.agent?.length ? f.agent.map((a) => MCP_FORMATS[ws.registry[a]!.mcp.format]?.kind ?? "json") : undefined;
  return sync({ scope: "all", quiet: false, withCwd: true, restore: { names: [item.slice("mcp:".length)], kinds } }, inv.deps);
}

function userLocation(ws: Workspace, agent: string): string {
  const def = ws.registry[agent]!;
  const kind = MCP_FORMATS[def.mcp.format]?.kind;
  return mcpLocation(kind ?? "json", kind === "claude" ? null : expandHome(def.mcp.user ?? ""));
}

export async function loginCommand(
  inv: Invocation, server: string, f: { agent?: string[]; noBrowser?: boolean }, io: LoginIo = defaultIo,
): Promise<Result> {
  const ws = await loadWorkspace(inv.deps);
  if (!isWorkspace(ws)) return ws;
  const item = server.startsWith("mcp:") ? server : `mcp:${server}`;
  const name = item.slice("mcp:".length);
  const bad = checkItem(ws, item) ?? checkAgents(ws, f.agent ?? []);
  if (bad) return bad;
  const def = ws.policy.mcp[name];
  if (!def?.url) return usage(`${item} is not a url server, so it has no sign-in.`);

  const given = ws.agents.filter((a) => explain(ws.policy, item, a, null).visible);
  const state = loadState();
  const agents = f.agent?.length ? f.agent : given;
  const effect: Effect[] = [];
  const unchanged = [];
  const failed: string[] = [];
  for (const agent of agents) {
    const step = LOGINS[agent]?.(name, def, { noBrowser: !!f.noBrowser });
    if (!step) {
      unchanged.push(note("login_unsupported", `${agentLabel(agent)} has no sign-in command; sign in from inside ${agentLabel(agent)}`, [item]));
      continue;
    }
    if (!given.includes(agent)) {
      unchanged.push(note("login_not_given", `${item} is not given to ${agentLabel(agent)} at user scope, so ${NAME} did not sign it in`, [item]));
      continue;
    }
    if (ws.policy.agents[agent]?.mcp?.ignore?.includes(name)) {
      unchanged.push(note("login_ignored", `${agentLabel(agent)} manages ${item} itself (ignore list), so ${NAME} did not sign it in`, [item]));
      continue;
    }
    if (removedAt(state, userLocation(ws, agent)).includes(name)) {
      unchanged.push(note("removed_locally", `${item} was removed from ${agentLabel(agent)} on this device; run ${NAME} restore ${item} --agent ${agent} first`, [item]));
      continue;
    }
    if (inv.flags.dryRun) {
      effect.push({ item, agent, scope: "user", layer: "login", before: "requested", after: "signed in", state: "planned" });
      continue;
    }
    process.stderr.write(`Signing in to ${item} for ${agentLabel(agent)}\n`);
    let ok: boolean;
    try {
      ok = step.kind === "pi" ? await io.piAuth(name) : (await io.interactive(step.cmd, step.args)) === 0;
    } catch {
      ok = false;
    }
    effect.push({ item, agent, scope: "user", layer: "login", before: "requested", after: ok ? "signed in" : "failed", state: "applied" });
    if (!ok) failed.push(agentLabel(agent));
  }
  if (!effect.length) return result("no_change", { changedText: "Nothing. No agent was signed in.", unchanged });
  if (inv.flags.dryRun) {
    const flags = [...(f.agent ?? []).map((a) => ` --agent ${a}`), ...(f.noBrowser ? [" --no-browser"] : [])].join("");
    return result("planned", { plannedExit: 0, effect, unchanged, next: [`Run ${NAME} login ${name}${flags} without --dry-run to sign in`] });
  }
  if (failed.length) {
    return result("refused", {
      effect, unchanged,
      needsYou: [{ reason_code: "login_failed", action: `Sign-in to ${item} failed for ${listText(failed)}. Check the browser page for the error, then run ${NAME} login ${name} again.` }],
    });
  }
  return result("applied", { changedText: `Signed in to ${item} for ${listText(effect.map((e) => agentLabel(e.agent)))}.`, effect, unchanged });
}

// Windows needs a shell to find .cmd shims; one command string avoids Node's warning about shell plus an args array.
const launch = (cmd: string, args: string[], stdio: StdioOptions) =>
  process.platform === "win32" ? spawn([cmd, ...args].join(" "), { stdio, shell: true }) : spawn(cmd, args, { stdio });

const defaultIo: LoginIo = {
  interactive: (cmd, args) => new Promise((resolve, reject) => {
    const child = launch(cmd, args, "inherit");
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  }),
  piAuth: (server) => new Promise((resolve) => {
    const child = launch("pi", ["--mode", "rpc", "--no-session"], ["pipe", "pipe", "inherit"]);
    let ask: Interface | undefined;
    let done = false;
    const timer = setTimeout(() => finish(false), 10 * 60_000);
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ask?.close();
      child.kill();
      resolve(ok);
    };
    child.on("error", () => finish(false));
    child.on("exit", () => finish(false));
    const send = (msg: object) => child.stdin!.write(`${JSON.stringify(msg)}\n`);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let ev: { type?: string; command?: string; success?: boolean; data?: { disposition?: string }; method?: string; id?: string; title?: string; message?: string };
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      // Anything but "handled" means no extension took /mcp-auth and the prompt went to the model: stop before it runs.
      if (ev.type === "response" && ev.command === "prompt") {
        if (!ev.success || ev.data?.disposition !== "handled") finish(false);
        return;
      }
      if (ev.type !== "extension_ui_request") return;
      if (ev.method === "input") {
        // The adapter also catches the callback itself; the pasted URL is only needed when the browser cannot reach it.
        const prompt = (ev.title ?? "").replace(/\x1b\]8;;[^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;]*m/g, "");
        process.stderr.write(`${prompt}\n`);
        if (!process.stdin.isTTY) return;
        ask = createInterface({ input: process.stdin, output: process.stderr });
        ask.question("> ", (value) => send({ type: "extension_ui_response", id: ev.id, value }));
      } else if (ev.method === "notify" && /OAuth authentication successful/.test(ev.message ?? "")) finish(true);
      else if (ev.method === "notify" && /OAuth authentication failed|Failed to authenticate/.test(ev.message ?? "")) finish(false);
    });
    send({ type: "prompt", message: `/mcp-auth ${server}` });
  }),
};
