import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Env } from "../agents/registry.js";
import { configDir } from "../device.js";
import type { Runner } from "../exec.js";
import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { NAME } from "../name.js";
import { saveState, type State } from "../state.js";
import { emptyStep, type Launch, type Step } from "./launch.js";

export const SYNC_INTERVAL_MIN = 20;

export interface ServiceDeps {
  run: Runner;
  state: State;
  platform?: NodeJS.Platform;
  uid?: number;
  env?: Env;
  sleep?: (ms: number) => Promise<void>;
}

interface Service {
  name: string;
  files: { path: string; text: string }[];
  load: { cmd: string; args: string[]; optional?: boolean; tries?: number }[];
}

// launchctl bootout returns before the old job is gone; bootstrap fails with error 5 until it is.
const BOOTSTRAP_TRIES = 5;
const RETRY_MS = 200;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plist(label: string, args: string[], path: string | undefined, extra: string): string {
  const env = path ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${xml(path)}</string>\n  </dict>\n` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
${env}  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
${extra}</dict>
</plist>
`;
}

// systemd expands $ in ExecStart, so a literal dollar has to be doubled.
const unitQuote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, () => "$$")}"`;
const vbsQuote = (s: string) => `""${s.replace(/"/g, '""""')}""`;

function services(l: Launch, platform: NodeJS.Platform, uid: number, env: Env): Service[] {
  const home = homedir();
  const sync = [l.node, l.cli, "hook", "sync"];
  const watch = [l.node, l.cli, "watch"];
  if (platform === "darwin") {
    const dir = join(home, "Library", "LaunchAgents");
    const agent = (name: string, args: string[], extra: string): Service => {
      const label = `com.${NAME}.${name}`;
      const path = join(dir, `${label}.plist`);
      return {
        name, files: [{ path, text: plist(label, args, env.PATH, extra) }],
        load: [
          { cmd: "launchctl", args: ["bootout", `gui/${uid}/${label}`], optional: true },
          { cmd: "launchctl", args: ["bootstrap", `gui/${uid}`, path], tries: BOOTSTRAP_TRIES },
        ],
      };
    };
    return [
      agent("sync", sync, `  <key>StartInterval</key>\n  <integer>${SYNC_INTERVAL_MIN * 60}</integer>\n`),
      agent("watch", watch, "  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n"),
    ];
  }
  if (platform === "win32") {
    const vbs = (name: string, args: string[]) => ({
      path: join(configDir(), `${name}.vbs`),
      text: `CreateObject("WScript.Shell").Run "${args.map(vbsQuote).join(" ")}", 0, False\r\n`,
    });
    const task = (name: string) => `${NAME}-${name}`;
    const tr = (file: string) => `wscript.exe //B //Nologo "${file}"`;
    const s = vbs("sync", sync);
    const w = vbs("watch", watch);
    return [
      { name: "sync", files: [s], load: [{ cmd: "schtasks", args: ["/Create", "/F", "/TN", task("sync"), "/SC", "MINUTE", "/MO", String(SYNC_INTERVAL_MIN), "/TR", tr(s.path)] }] },
      {
        name: "watch", files: [w],
        load: [
          { cmd: "schtasks", args: ["/Create", "/F", "/TN", task("watch"), "/SC", "ONLOGON", "/TR", tr(w.path)] },
          { cmd: "schtasks", args: ["/End", "/TN", task("watch")], optional: true },
          { cmd: "schtasks", args: ["/Run", "/TN", task("watch")] },
        ],
      },
    ];
  }
  const dir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  const exec = (args: string[]) => args.map(unitQuote).join(" ");
  const pathLine = env.PATH ? `Environment=${unitQuote(`PATH=${env.PATH}`)}\n` : "";
  const unit = (name: string) => `${NAME}-${name}`;
  const ctl = (...args: string[]) => ({ cmd: "systemctl", args: ["--user", ...args] });
  return [
    {
      name: "sync",
      files: [
        { path: join(dir, `${unit("sync")}.service`), text: `[Unit]\nDescription=${NAME} sync\n\n[Service]\nType=oneshot\n${pathLine}ExecStart=${exec(sync)}\n` },
        { path: join(dir, `${unit("sync")}.timer`), text: `[Unit]\nDescription=${NAME} sync every ${SYNC_INTERVAL_MIN} minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=${SYNC_INTERVAL_MIN}min\n\n[Install]\nWantedBy=timers.target\n` },
      ],
      load: [ctl("daemon-reload"), ctl("enable", "--now", `${unit("sync")}.timer`)],
    },
    {
      name: "watch",
      files: [{ path: join(dir, `${unit("watch")}.service`), text: `[Unit]\nDescription=${NAME} watcher\n\n[Service]\n${pathLine}ExecStart=${exec(watch)}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n` }],
      load: [ctl("daemon-reload"), ctl("enable", `${unit("watch")}.service`), ctl("restart", `${unit("watch")}.service`)],
    },
  ];
}

const digest = (s: Service) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

// Loads a service only when its files or load commands changed since the last successful load.
export async function installServices(l: Launch, deps: ServiceDeps): Promise<Step> {
  const step = emptyStep();
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  for (const s of services(l, platform, deps.uid ?? process.getuid?.() ?? 0, env)) {
    const key = `service:${platform}:${s.name}`;
    let wrote = false;
    try {
      for (const f of s.files) wrote = (await editFile(f.path, () => f.text)) || wrote;
    } catch (e) {
      if (!(e instanceof TrackedPathError || e instanceof TrackedCheckError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
      step.needsYou.push({ reason_code: "service_failed", action: `Could not write the ${NAME} ${s.name} service (${(e as Error).message}); fix it, then run ${NAME} install-device again.` });
      continue;
    }
    if (!wrote && deps.state.keys[key] === digest(s)) continue;
    let failed: string | null = null;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    for (const c of s.load) {
      let r = { status: -1, stdout: "", stderr: "" };
      for (let i = 0; i < (c.tries ?? 1); i++) {
        if (i) await sleep(RETRY_MS);
        r = await deps.run(c.cmd, c.args).catch((e: unknown) => ({ status: -1, stdout: "", stderr: (e as Error).message }));
        if (r.status === 0) break;
      }
      if (r.status !== 0 && !c.optional) {
        failed = `${c.cmd} ${c.args.join(" ")}: ${r.stderr.trim().split("\n")[0] || `exit ${r.status}`}`;
        break;
      }
    }
    if (failed) {
      delete deps.state.keys[key];
      step.needsYou.push({ reason_code: "service_failed", action: `Could not start the ${NAME} ${s.name} service (${failed}); fix it, then run ${NAME} install-device again.` });
    } else {
      deps.state.keys[key] = digest(s);
      step.changed.push({ operation: "service", item: `service:${s.name}`, summary: s.name === "sync" ? `Scheduled ${NAME} sync every ${SYNC_INTERVAL_MIN} minutes` : `Started the ${NAME} watcher` });
    }
    const blocked = saveState(deps.state);
    if (blocked) step.needsYou.push(blocked);
  }
  return step;
}
