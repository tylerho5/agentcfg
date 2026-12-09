import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { Env } from "../agents/registry.js";
import { configDir, type Triggers } from "../device.js";
import type { Runner } from "../exec.js";
import { EditConflictError, editFile, TrackedCheckError, TrackedPathError } from "../fsedit.js";
import { NAME } from "../name.js";
import { saveState, type State } from "../state.js";
import { emptyStep, type Launch, type Step } from "./launch.js";

export const SYNC_INTERVAL_MIN = 20;
export const WATCH_PID = "watch.pid";
export const SERVE_PID = "serve.pid";
const WATCH_RESTART_MS = 30_000;

export interface ServiceDeps {
  run: Runner;
  state: State;
  platform?: NodeJS.Platform;
  uid?: number;
  env?: Env;
  sleep?: (ms: number) => Promise<void>;
  // Which services to have: one whose trigger is off is removed. Omitted, the timer and the watcher are installed.
  triggers?: Pick<Triggers, ServiceTrigger>;
}

type ServiceTrigger = "timer" | "watch" | "serve";
const DEFAULT_SERVICES: Pick<Triggers, ServiceTrigger> = { timer: true, watch: true, serve: false };

// The long-running services, each a node process the OS restarts after it exits.
const DAEMONS = { watch: { pid: WATCH_PID, label: "watcher" }, serve: { pid: SERVE_PID, label: "dashboard server" } } as const;

const SUMMARY: Record<ServiceTrigger, { added: string; removed: string }> = {
  timer: { added: `Scheduled ${NAME} sync every ${SYNC_INTERVAL_MIN} minutes`, removed: `Removed the ${NAME} ${SYNC_INTERVAL_MIN}-minute sync` },
  watch: { added: `Started the ${NAME} watcher`, removed: `Stopped and removed the ${NAME} watcher` },
  serve: { added: `Started the ${NAME} dashboard server`, removed: `Stopped and removed the ${NAME} dashboard server` },
};

interface Service {
  name: string;
  trigger: ServiceTrigger;
  // Stops and unregisters the service; each step may fail when it is already gone.
  unload: { cmd: string; args: string[] }[];
  files: { path: string; text: string; encoding?: BufferEncoding }[];
  load: { cmd: string; args: string[]; optional?: boolean; tries?: number }[];
  // Exits 0 while the OS still has the service registered, so one removed outside enplace is loaded again.
  loaded: { cmd: string; args: string[] };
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

// systemd expands $ in ExecStart, so a literal dollar has to be doubled (D8).
const unitQuote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, () => "$$")}"`;
const vbsQuote = (s: string) => `""${s.replace(/"/g, '""""')}""`;

// Task Scheduler's defaults only start a task on AC power and stop it when the laptop unplugs. A task created from
// these flags-free XML definitions keeps running on battery (D7).
const TASK_START = "2000-01-01T00:00:00";

// A LogonTrigger without a UserId fires for any user, which only an administrator may register.
function taskXml(vbsPath: string, trigger: "every" | "logon", user: string, description: string): string {
  const triggers = trigger === "every"
    ? `    <TimeTrigger>\n      <StartBoundary>${TASK_START}</StartBoundary>\n      <Enabled>true</Enabled>\n      <Repetition>\n        <Interval>PT${SYNC_INTERVAL_MIN}M</Interval>\n        <StopAtDurationEnd>false</StopAtDurationEnd>\n      </Repetition>\n    </TimeTrigger>\n`
    : `    <LogonTrigger>\n      <Enabled>true</Enabled>\n      <UserId>${xml(user)}</UserId>\n    </LogonTrigger>\n`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(`${NAME} ${description}`)}</Description>
  </RegistrationInfo>
  <Triggers>
${triggers}  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>//B //Nologo "${xml(vbsPath)}"</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

// The watcher runs detached behind wscript, so schtasks /End cannot stop it: a new watcher stops the old pid (D7).
export function claimWatcher(pidFile: string, pid = process.pid, kill: (pid: number) => void = (p) => process.kill(p, "SIGTERM")): { replaced: number | null } {
  let replaced: number | null = null;
  try {
    const old = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(old) && old > 0 && old !== pid) {
      try {
        kill(old);
        replaced = old;
      } catch {
        // already gone, or not ours to stop
      }
    }
  } catch {
    // no pidfile yet
  }
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, `${pid}\n`);
  } catch {
    // the watcher still runs; the next start takes the file
  }
  return { replaced };
}

function services(l: Launch, platform: NodeJS.Platform, uid: number, env: Env): Service[] {
  const home = homedir();
  const sync = [l.node, l.cli, "hook", "sync"];
  const watch = [l.node, l.cli, "watch"];
  const serve = [l.node, l.cli, "serve"];
  if (platform === "darwin") {
    const dir = join(home, "Library", "LaunchAgents");
    const keepAlive = "  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n";
    const agent = (name: string, trigger: ServiceTrigger, args: string[], extra: string): Service => {
      const label = `com.${NAME}.${name}`;
      const path = join(dir, `${label}.plist`);
      return {
        name, trigger, files: [{ path, text: plist(label, args, env.PATH, extra) }],
        unload: [{ cmd: "launchctl", args: ["bootout", `gui/${uid}/${label}`] }],
        load: [
          { cmd: "launchctl", args: ["bootout", `gui/${uid}/${label}`], optional: true },
          { cmd: "launchctl", args: ["bootstrap", `gui/${uid}`, path], tries: BOOTSTRAP_TRIES },
        ],
        loaded: { cmd: "launchctl", args: ["print", `gui/${uid}/${label}`] },
      };
    };
    return [
      agent("sync", "timer", sync, `  <key>StartInterval</key>\n  <integer>${SYNC_INTERVAL_MIN * 60}</integer>\n`),
      agent("watch", "watch", watch, keepAlive),
      agent("serve", "serve", serve, keepAlive),
    ];
  }
  if (platform === "win32") {
    // A daemon's launcher relaunches node after it exits, like KeepAlive and Restart=always. It stops instead
    // when the daemon's pid file names a live one: another daemon claimed the file, so another loop owns it.
    const vbs = (name: string, args: string[], keepAlive = false) => {
      const run = `Run "${args.map(vbsQuote).join(" ")}", 0, ${keepAlive}`;
      const pidFile = join(configDir(), `${name}.pid`);
      const guard = [
        "  pid = 0",
        "  On Error Resume Next",
        `  pid = CLng(Trim(Replace(Replace(fso.OpenTextFile("${pidFile.replace(/"/g, '""')}").ReadAll, vbCr, ""), vbLf, "")))`,
        "  On Error GoTo 0",
        `  If pid > 0 Then If GetObject("winmgmts:").ExecQuery("select * from Win32_Process where ProcessId=" & pid & " and Name like 'node%' and CommandLine like '%cli.js%${name}%'").Count > 0 Then Exit Do`,
      ].join("\r\n");
      return {
        path: join(configDir(), `${name}.vbs`),
        text: keepAlive
          ? `Set sh = CreateObject("WScript.Shell")\r\nSet fso = CreateObject("Scripting.FileSystemObject")\r\nDo\r\n  sh.${run}\r\n  WScript.Sleep ${WATCH_RESTART_MS}\r\n${guard}\r\nLoop\r\n`
          : `CreateObject("WScript.Shell").${run}\r\n`,
      };
    };
    const task = (name: string) => `${NAME}-${name}`;
    const user = env.USERNAME ? (env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME) : userInfo().username;
    const query = (name: string) => ({ cmd: "schtasks", args: ["/Query", "/TN", task(name)] });
    const spec = (name: string, vbsPath: string, description: string) => ({
      path: join(configDir(), `${name}.task.xml`),
      // schtasks only reads a task definition as UTF-16LE with a BOM.
      text: `\uFEFF${taskXml(vbsPath, name === "sync" ? "every" : "logon", user, description)}`,
      encoding: "utf16le" as BufferEncoding,
    });
    const s = vbs("sync", sync);
    const sx = spec("sync", s.path, "sync");
    const daemon = (name: keyof typeof DAEMONS, args: string[]): Service => {
      const v = vbs(name, args, true);
      const x = spec(name, v.path, DAEMONS[name].label);
      return {
        name, trigger: name, files: [v, x],
        // Ending the task stops the wscript loop; the node it started outlives it, so it is stopped by pid afterwards.
        unload: [{ cmd: "schtasks", args: ["/End", "/TN", task(name)] }, { cmd: "schtasks", args: ["/Delete", "/F", "/TN", task(name)] }],
        load: [
          { cmd: "schtasks", args: ["/End", "/TN", task(name)], optional: true },
          { cmd: "schtasks", args: ["/Create", "/F", "/TN", task(name), "/XML", x.path] },
          { cmd: "schtasks", args: ["/Run", "/TN", task(name)] },
        ],
        loaded: query(name),
      };
    };
    return [
      {
        name: "sync", trigger: "timer", files: [s, sx],
        load: [{ cmd: "schtasks", args: ["/Create", "/F", "/TN", task("sync"), "/XML", sx.path] }],
        loaded: query("sync"),
        unload: [{ cmd: "schtasks", args: ["/Delete", "/F", "/TN", task("sync")] }],
      },
      daemon("watch", watch),
      daemon("serve", serve),
    ];
  }
  const dir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  const exec = (args: string[]) => args.map(unitQuote).join(" ");
  const pathLine = env.PATH ? `Environment=${unitQuote(`PATH=${env.PATH}`)}\n` : "";
  const unit = (name: string) => `${NAME}-${name}`;
  const ctl = (...args: string[]) => ({ cmd: "systemctl", args: ["--user", ...args] });
  const daemon = (name: keyof typeof DAEMONS, args: string[]): Service => ({
    name, trigger: name,
    unload: [ctl("disable", "--now", `${unit(name)}.service`)],
    files: [{ path: join(dir, `${unit(name)}.service`), text: `[Unit]\nDescription=${NAME} ${DAEMONS[name].label}\n\n[Service]\n${pathLine}ExecStart=${exec(args)}\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n` }],
    load: [ctl("daemon-reload"), ctl("enable", `${unit(name)}.service`), ctl("restart", `${unit(name)}.service`)],
    loaded: ctl("is-enabled", `${unit(name)}.service`),
  });
  return [
    {
      name: "sync", trigger: "timer",
      unload: [ctl("disable", "--now", `${unit("sync")}.timer`)],
      files: [
        { path: join(dir, `${unit("sync")}.service`), text: `[Unit]\nDescription=${NAME} sync\n\n[Service]\nType=oneshot\n${pathLine}ExecStart=${exec(sync)}\n` },
        { path: join(dir, `${unit("sync")}.timer`), text: `[Unit]\nDescription=${NAME} sync every ${SYNC_INTERVAL_MIN} minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=${SYNC_INTERVAL_MIN}min\n\n[Install]\nWantedBy=timers.target\n` },
      ],
      load: [ctl("daemon-reload"), ctl("enable", "--now", `${unit("sync")}.timer`)],
      loaded: ctl("is-enabled", `${unit("sync")}.timer`),
    },
    daemon("watch", watch),
    daemon("serve", serve),
  ];
}

const digest = (s: Service) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

// schtasks /Delete's exit status is not read, so a Windows task is checked by asking whether it is still registered.
const taskRegistered = async (s: Service, run: Runner) => (await run(s.loaded.cmd, s.loaded.args).catch(() => ({ status: -1 }))).status === 0;

// A service whose trigger is off: unregistered and its files deleted, or left alone when none of it is there.
// With `verify`, a Windows task still registered afterwards is reported, and its files and record stay.
async function removeService(s: Service, key: string, platform: NodeJS.Platform, deps: ServiceDeps, step: Step, verify = false): Promise<void> {
  const check = verify && platform === "win32";
  const present = s.files.filter((f) => existsSync(f.path));
  if (!present.length && deps.state.keys[key] === undefined && !(check && (await taskRegistered(s, deps.run)))) return;
  for (const c of s.unload) await deps.run(c.cmd, c.args).catch(() => undefined);
  if (platform === "win32" && s.trigger !== "timer") await stopDaemonNode(deps.run, DAEMONS[s.trigger].pid);
  if (check && (await taskRegistered(s, deps.run))) {
    const task = s.loaded.args.at(-1)!;
    step.needsYou.push({ reason_code: "service_failed", action: `Could not remove the ${NAME} ${s.name} scheduled task ${task}; delete it with schtasks /Delete /F /TN ${task}, then run ${NAME} uninstall again.` });
    return;
  }
  for (const f of present) rmSync(f.path, { force: true });
  delete deps.state.keys[key];
  step.changed.push({ operation: "service", item: `service:${s.name}`, summary: SUMMARY[s.trigger].removed });
  const blocked = saveState(deps.state);
  if (blocked) step.needsYou.push(blocked);
}

// The filter on the image name keeps a pid the OS has since reused for another program from being stopped.
async function stopDaemonNode(run: Runner, pidName: string): Promise<void> {
  const pidFile = join(configDir(), pidName);
  let pid = NaN;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch {
    return;
  }
  if (Number.isInteger(pid) && pid > 0) {
    await run("taskkill", ["/F", "/FI", `PID eq ${pid}`, "/FI", "IMAGENAME eq node.exe"]).catch(() => undefined);
  }
  rmSync(pidFile, { force: true });
}

// What a service leaves on this device: its files, and the state record that says it was started.
export interface ServiceFootprint {
  name: string;
  files: string[];
  key: string;
  loaded: { cmd: string; args: string[] };
}

export function serviceFootprints(l: Launch, deps: Pick<ServiceDeps, "platform" | "uid" | "env">): ServiceFootprint[] {
  const platform = deps.platform ?? process.platform;
  return services(l, platform, deps.uid ?? process.getuid?.() ?? 0, deps.env ?? process.env)
    .map((s) => ({ name: s.name, files: s.files.map((f) => f.path), key: `service:${platform}:${s.name}`, loaded: s.loaded }));
}

// Stops and unregisters the named service and deletes its files; one that is already gone is left alone.
export async function removeServices(l: Launch, deps: ServiceDeps, names: string[], opts: { verify?: boolean } = {}): Promise<Step> {
  const step = emptyStep();
  const platform = deps.platform ?? process.platform;
  for (const s of services(l, platform, deps.uid ?? process.getuid?.() ?? 0, deps.env ?? process.env)) {
    if (names.includes(s.name)) await removeService(s, `service:${platform}:${s.name}`, platform, deps, step, opts.verify);
  }
  return step;
}

// Loads a service only when its files or load commands changed since the last successful load.
export async function installServices(l: Launch, deps: ServiceDeps): Promise<Step> {
  const step = emptyStep();
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  for (const s of services(l, platform, deps.uid ?? process.getuid?.() ?? 0, env)) {
    const key = `service:${platform}:${s.name}`;
    if (!(deps.triggers ?? DEFAULT_SERVICES)[s.trigger]) {
      await removeService(s, key, platform, deps, step);
      continue;
    }
    let wrote = false;
    try {
      for (const f of s.files) wrote = (await editFile(f.path, () => f.text, { ...(f.encoding ? { encoding: f.encoding } : {}) })) || wrote;
    } catch (e) {
      if (!(e instanceof TrackedPathError || e instanceof TrackedCheckError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
      step.needsYou.push({ reason_code: "service_failed", action: `Could not write the ${NAME} ${s.name} service (${(e as Error).message}); fix it, then run ${NAME} install-device again.` });
      continue;
    }
    if (!wrote && deps.state.keys[key] === digest(s)) {
      const probe = await deps.run(s.loaded.cmd, s.loaded.args).catch(() => ({ status: -1 }));
      if (probe.status === 0) continue;
    }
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
      step.changed.push({ operation: "service", item: `service:${s.name}`, summary: SUMMARY[s.trigger].added });
    }
    const blocked = saveState(deps.state);
    if (blocked) step.needsYou.push(blocked);
  }
  return step;
}
