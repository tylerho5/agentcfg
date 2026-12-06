import { loadWorkspace } from "../commands/common.js";
import { runCommand } from "../exec.js";
import { NAME } from "../name.js";
import { renderText } from "../output.js";
import type { SyncDeps } from "../sync.js";
import { answers, deviceTokenHashes, listenPlan, localUrl, openBrowser, readOrCreateToken, tokenHash } from "./hub.js";
import { serveMain, type Exec } from "./server.js";

type Opts = Record<string, unknown>;
const say = (line: string) => process.stdout.write(`${line}\n`);

function port(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`--port takes a port number from 1 to 65535, not ${String(v)}`);
  return n;
}

export const serveCommand = (deps: SyncDeps, exec: Exec, o: Opts) =>
  serveMain({ deps, exec, host: o.host as string | undefined, port: port(o.port) });

// Opens the hub's dashboard from any other device; on the hub, or with no hub named, opens this device's and starts it if needed.
export async function uiCommand(deps: SyncDeps, exec: Exec, o: Opts): Promise<void> {
  const ws = await loadWorkspace(deps);
  if (!("policy" in ws)) throw new Error(renderText(ws).trim());
  const open = (url: string) => openBrowser(url, deps.run ?? runCommand, deps.platform);
  const hub = ws.policy.dashboard;
  const self = ws.device.device;
  if (hub && hub.hub !== self) {
    const token = readOrCreateToken();
    const link = `${hub.url}/#token=${token}`;
    if (!deviceTokenHashes(ws.device.repo).has(tokenHash(token))) {
      say(`${hub.hub} accepts this link once it has this device's token: run ${NAME} sync here, and ${hub.hub} takes it at its next sync.`);
    }
    if (o.print) {
      say(link);
      return;
    }
    if (!(await answers(hub.url))) throw new Error(`${hub.hub} did not answer at ${hub.url}. Start ${NAME} serve there, or run ${NAME} install <repo-url> --serve on it`);
    say(`Opening the dashboard on ${hub.hub}`);
    await open(link);
    return;
  }
  const plan = listenPlan(ws.policy, self, { port: port(o.port) });
  if ("refused" in plan) throw new Error(plan.refused);
  const token = readOrCreateToken();
  const local = localUrl(plan.port, token);
  if (o.print) {
    say(local);
    if (hub) say(`${hub.url}/#token=${token}`);
    return;
  }
  if (await answers(`http://127.0.0.1:${plan.port}`)) {
    say(`Opening ${local}`);
    await open(local);
    return;
  }
  await serveMain({ deps, exec, port: plan.port, onListen: async (url) => void (await open(url)) });
}
