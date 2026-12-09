import { isDeepStrictEqual } from "node:util";
import { NAME } from "../name.js";
import type { Effect, Result } from "../output.js";
import { defineItem, setMcpFields, type Value } from "../policy/edit.js";
import { give, reachFields } from "../policy/reach.js";
import type { McpDef, OAuthDef } from "../policy/types.js";
import { propose, type Proposal } from "./change.js";
import { listText, refused, usage, type Invocation } from "./common.js";
import { isResolved, resolveTarget } from "./items.js";

export interface McpSetFlags {
  // the server command and its arguments, as given after --
  command: string[];
  url?: string;
  oauth?: boolean;
  clientId?: string;
  callbackPort?: string;
  scope?: string[];
  clientSecret?: string;
  env?: string[];
  sensitive?: boolean;
  agent?: string[];
  repo?: string[];
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const DEFINITION_KEYS = ["command", "args", "url", "env", "oauth", "sensitive"] as const;
const unique = (xs: string[] = []) => [...new Set(xs)];
// false and [] write nothing, so they equal an absent key; key order does not count, since the parser and the flags build oauth in different orders.
const absent = (v: unknown) => v === undefined || v === false || (Array.isArray(v) && v.length === 0);
const same = (a: unknown, b: unknown) => (absent(a) && absent(b)) || isDeepStrictEqual(a, b);

const alreadyDefined = (item: string): Result =>
  refused("mcp_reach_flags", {
    effectNote: "None. The server is already defined.",
    unchanged: `${item} is already defined, so --agent and --repo do not apply. ${NAME} wrote nothing`,
    needs: "Use give, only or deny to change where the server reaches",
    next: `Run ${NAME} give ${item} --agent <id> --repo <repo>, or ${NAME} only or ${NAME} deny with the same targets`,
  });

const sensitiveEverywhere = (item: string): Result =>
  refused("sensitive_everywhere", {
    effectNote: "None. A sensitive server cannot reach every repo.",
    unchanged: `${item} is sensitive. ${NAME} will not give it to everywhere`,
    needs: "Choose named repos with --repo", next: "Add --repo for each repo that may use the server, then retry",
  });

// The definition the flags ask for, on top of the server's current one.
function definitionOf(cur: McpDef, f: McpSetFlags): McpDef | Result {
  const command = f.command.length > 0;
  const oauthFlags = !!f.oauth || f.clientId !== undefined || f.callbackPort !== undefined || !!f.scope?.length || f.clientSecret !== undefined;
  const form = command ? "command" : f.url !== undefined ? "url" : cur.url !== undefined ? "url" : cur.command !== undefined ? "command" : null;
  if (command && f.url !== undefined) return usage("Give a command after -- or --url, not both.");
  if (!form) return usage("Give a command after -- or --url, to say what the server runs or where it is.");
  if (form === "command" && oauthFlags) return usage("--oauth and its options apply to a --url server.");
  if (form === "url" && f.env?.length) return usage("--env applies to a server that runs a command.");
  if (command && !f.command[0]) return usage("The command is empty.");
  if (f.callbackPort !== undefined && !/^\d+$/.test(f.callbackPort)) return usage("--callback-port takes a port number.");
  if (f.url !== undefined) {
    try {
      new URL(f.url);
    } catch {
      return usage("--url takes a full URL, such as https://example.com/mcp.");
    }
  }
  const sensitive = f.sensitive === undefined ? cur.sensitive : f.sensitive ? true : undefined;
  if (form === "command") {
    const args = command ? f.command.slice(1) : cur.args;
    const env = f.env?.length ? unique(f.env) : cur.env;
    return {
      command: command ? f.command[0]! : cur.command, ...(args?.length ? { args } : {}), ...(env ? { env } : {}), ...(sensitive ? { sensitive } : {}),
    };
  }
  const base: OAuthDef = cur.oauth ?? {};
  const oauth: OAuthDef | undefined = oauthFlags || cur.oauth
    ? {
      ...((f.clientId ?? base.client_id) !== undefined ? { client_id: f.clientId ?? base.client_id } : {}),
      ...(f.callbackPort !== undefined ? { callback_port: Number(f.callbackPort) } : base.callback_port !== undefined ? { callback_port: base.callback_port } : {}),
      ...(f.scope?.length ? { scopes: unique(f.scope) } : base.scopes ? { scopes: base.scopes } : {}),
      ...((f.clientSecret ?? base.client_secret) !== undefined ? { client_secret: f.clientSecret ?? base.client_secret } : {}),
    }
    : undefined;
  return { url: f.url ?? cur.url!, ...(oauth ? { oauth } : {}), ...(sensitive ? { sensitive } : {}) };
}

// Creates or updates an MCP server's definition. A new server's reach comes from --agent and --repo as give would set it;
// an existing server keeps its reach, its native tables and its skills, and only the definition keys the flags name change.
export function mcpSet(inv: Invocation, input: string, f: McpSetFlags): Promise<Result> {
  return propose(inv, async (ws): Promise<Proposal | Result> => {
    const name = input.replace(/^mcp:/, "");
    const item = `mcp:${name}`;
    const existing = ws.policy.mcp[name];
    const touches = f.command.length || f.url !== undefined || f.oauth || f.clientId !== undefined || f.callbackPort !== undefined ||
      f.scope?.length || f.clientSecret !== undefined || f.env?.length || f.sensitive !== undefined;
    if (existing && (f.agent?.length || f.repo?.length)) return alreadyDefined(item);
    if (!existing && !SERVER_NAME.test(name)) return usage("A server name takes letters, digits, hyphens and underscores.");
    if (existing && !touches) return usage("Name what to change: a command after --, --url, --env, --sensitive or an --oauth option.");
    const next = definitionOf(existing ?? {}, f);
    if ("status" in next) return next;
    const keys = DEFINITION_KEYS.filter((k) => !same(next[k], existing?.[k]));

    if (existing) {
      const fields = Object.fromEntries(keys.map((k) => [k, next[k] as unknown as Value | undefined]));
      return {
        op: "mcp_set", summary: `Changed ${listText(keys)} of ${item}`, items: [item], targets: [], entry: item, entryTable: true,
        edit: (text) => (keys.length ? setMcpFields(text, name, fields) : text),
        extraEffect: (state) => [definitionRow(item, "defined", "updated", state)],
        alreadyText: () => `${item} already has that definition. Nothing was written`,
      };
    }

    const t = await resolveTarget(ws, { agent: f.agent ?? [], repo: f.repo ?? [] });
    if (!isResolved(t)) return t;
    if (next.sensitive && (t.target.repos === null || t.target.repos.includes("*"))) return sensitiveEverywhere(item);
    const reach = give(undefined, t.target, ws.policy.groups);
    return {
      op: "mcp_set", summary: `Defined ${item} and gave it to ${t.label}`, items: [item], targets: [t.target], targetAgents: t.target.agents ?? undefined,
      ask: { verb: "give", items: [item] }, entry: item, entryTable: true,
      // The reach keys go into the new table with the definition, so its columns line up.
      edit: (text) => defineItem(text, item, { ...next, ...reachFields(reach) } as McpDef),
      extraEffect: (state) => [definitionRow(item, "absent", "defined", state)],
    };
  });
}

const definitionRow = (item: string, before: string, after: string, state: Effect["state"]): Effect =>
  ({ item, agent: "all", scope: "everywhere", layer: "definition", before, after, state });
