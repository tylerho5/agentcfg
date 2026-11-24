import { existsSync, readFileSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { activeAgents, builtinAgents, DEFAULT_ACTIVE, loadRegistry, type AgentDef, type Env } from "../agents/registry.js";
import { configDir, discoverCheckouts, expandHome } from "../device.js";
import { startMemoryDaemon } from "../memory/daemon.js";
import { isReady, memoryReady } from "../memory/ready.js";
import { memorySync } from "../memory/sync.js";
import { SETTLE_MS } from "../intake.js";
import { POLICY_FILE } from "../name.js";
import { surfaces } from "../surfaces.js";
import { readDevice, sync, type SyncDeps } from "../sync.js";
import { claimWatcher, WATCH_PID } from "./timer.js";
import { parsePolicyAt } from "../sources/catalog.js";
import { buildIdentity } from "../version.js";

export { WATCH_PID };

export const DEBOUNCE_MS = 5_000;
export const BUILD_CHECK_MS = 60_000;

export interface WatchTarget {
  path: string;
  // Only a change in what this returns counts; files agents rewrite constantly watch just their key paths.
  digest?: () => string;
}

export interface WatchOptions {
  paths: () => Promise<WatchTarget[]>;
  sync: () => Promise<unknown>;
  debounceMs?: number;
  settleMs?: number;
  watch?: typeof fsWatch;
}

interface Dir {
  watcher: FSWatcher;
  files: Map<string, WatchTarget> | null;
}

export function startWatch(opts: WatchOptions): { close: () => void } {
  const debounce = opts.debounceMs ?? DEBOUNCE_MS;
  const settle = opts.settleMs ?? SETTLE_MS + debounce;
  const watch = opts.watch ?? fsWatch;
  const dirs = new Map<string, Dir>();
  const seen = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let later: NodeJS.Timeout | undefined;
  let running = false;
  let pending = false;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(fire, debounce);
  };
  const fire = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    await opts.sync().catch(() => undefined);
    running = false;
    await refresh();
    if (pending) {
      pending = false;
      schedule();
    }
  };
  const onEvent = (dir: string, name: string | null) => {
    const d = dirs.get(dir);
    if (!d) return;
    if (d.files === null) {
      clearTimeout(later);
      if (!closed) later = setTimeout(fire, settle);
      return schedule();
    }
    const t = name ? d.files.get(name) : undefined;
    if (!t && name) return;
    if (t?.digest) {
      const now = safe(t.digest);
      if (seen.get(t.path) === now) return;
      seen.set(t.path, now);
    }
    schedule();
  };

  async function refresh() {
    if (closed) return;
    const targets = await opts.paths().catch(() => []);
    const want = new Map<string, Map<string, WatchTarget> | null>();
    for (const t of targets) {
      if (isDir(t.path)) {
        want.set(t.path, null);
        continue;
      }
      const dir = dirname(t.path);
      if (!isDir(dir)) continue;
      const files = want.has(dir) ? want.get(dir) : new Map<string, WatchTarget>();
      if (files === null) continue;
      files!.set(basename(t.path), t);
      want.set(dir, files!);
      if (t.digest && !seen.has(t.path)) seen.set(t.path, safe(t.digest));
    }
    for (const [dir, d] of dirs) {
      if (!want.has(dir)) {
        d.watcher.close();
        dirs.delete(dir);
      }
    }
    for (const [dir, files] of want) {
      const have = dirs.get(dir);
      if (have) {
        have.files = files;
        continue;
      }
      try {
        const watcher = watch(dir, { persistent: true }, (_e, name) => onEvent(dir, name ? name.toString() : null));
        watcher.on("error", () => {
          watcher.close();
          dirs.delete(dir);
        });
        dirs.set(dir, { watcher, files });
      } catch {
        // a folder that vanished between listing and watching is picked up on the next refresh
      }
    }
  }

  void refresh();
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(later);
      for (const d of dirs.values()) d.watcher.close();
      dirs.clear();
    },
  };
}

// Calls onStale once when the build this process started from is replaced on disk; an unreadable build counts as unchanged.
export function watchBuild(opts: { read?: () => string | null; onStale: () => void; everyMs?: number }): { close: () => void } {
  const read = opts.read ?? buildIdentity;
  let started = read();
  const timer = setInterval(() => {
    const now = read();
    if (now === null) return;
    if (started === null) started = now;
    else if (now !== started) {
      clearInterval(timer);
      opts.onStale();
    }
  }, opts.everyMs ?? BUILD_CHECK_MS);
  return { close: () => clearInterval(timer) };
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safe(fn: () => string): string {
  try {
    return fn();
  } catch {
    return "\0unreadable";
  }
}

export async function watchTargets(env: Env = process.env): Promise<WatchTarget[]> {
  const loaded = readDevice();
  if (!("device" in loaded)) return [];
  const device = loaded.device;
  const policyFile = join(device.repo, POLICY_FILE);
  let registry: Record<string, AgentDef> = builtinAgents(env);
  let agents = DEFAULT_ACTIVE;
  try {
    const parsed = parsePolicyAt(device.repo, readFileSync(policyFile, "utf8"));
    if (!parsed.errors.length) {
      registry = loadRegistry(parsed.policy, env);
      agents = activeAgents(parsed.policy).filter((a) => registry[a]);
    }
  } catch {
    // an unreadable policy still leaves the built-in agents' surfaces worth watching
  }
  const checkouts = await discoverCheckouts(device).catch(() => []);
  const byFile = new Map<string, ReturnType<typeof surfaces>>();
  for (const s of surfaces(registry, agents, checkouts, env)) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
  const files: WatchTarget[] = [...byFile].map(([path, rows]) => ({
    path,
    digest: () => {
      const text = existsSync(path) ? readFileSync(path, "utf8") : null;
      return JSON.stringify(rows.map((s) => (text === null ? null : s.format.read(text, s.project))));
    },
  }));
  const roots = [...new Set(agents.flatMap((a) => registry[a]!.skillRoots.user.map((r) => expandHome(r.path))))];
  return [{ path: policyFile }, ...files, ...roots.map((path) => ({ path }))];
}

export async function watchMain(deps: SyncDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  // Replaces the watcher an earlier install started: wscript detaches it from its task, so schtasks /End misses it.
  claimWatcher(join(configDir(), WATCH_PID));
  const w = startWatch({ paths: () => watchTargets(env), sync: () => sync({ scope: "all", quiet: true }, deps) });
  const ready = memoryReady();
  const m = isReady(ready) ? startMemoryDaemon({ cfg: ready.cfg, reload: () => { const r = memoryReady(); return isReady(r) ? r.cfg : null; }, env, sync: () => memorySync(deps) }) : undefined;
  await new Promise<void>((resolve) => {
    // The launcher (launchd, systemd or the Windows loop) restarts the watcher on the new build after this clean exit.
    const build = watchBuild({ onStale: () => stop() });
    const stop = () => {
      build.close();
      w.close();
      m?.close();
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
