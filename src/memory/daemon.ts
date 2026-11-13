import { existsSync, statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { relative } from "node:path";
import type { Env } from "../agents/registry.js";
import type { MemoryConfig } from "./config.js";
import { matchGlob } from "./glob.js";
import { expandPath, type FolderStoreSpec } from "./spec.js";
import { listFolders } from "./strategies.js";

export interface MemoryDaemonOptions {
  cfg: MemoryConfig;
  reload?: () => MemoryConfig | null;
  heartbeatMs?: number;
  sync: () => Promise<unknown>;
  env: Env;
  clock?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  watch?: typeof fsWatch;
  platform?: NodeJS.Platform;
}

const MAX_BACKOFF_MS = 300_000;
const HEARTBEAT_MS = 10_000;
const TEMP = /^\..*\.agentcfg-.*\.tmp$/;

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function counts(spec: FolderStoreSpec, root: string, rel: string | null): boolean {
  if (rel === null) return true;
  const path = rel.replace(/\\/g, "/");
  if (TEMP.test(path.slice(path.lastIndexOf("/") + 1))) return false;
  if (matchGlob(`${spec.folders}/**`, path) || matchGlob(spec.folders, path)) return true;
  return !path.includes("/") && (!path.includes(".") || isDir(`${root}/${path}`));
}

function failed(r: unknown): boolean {
  const res = r as { needsYou?: { reason_code: string }[]; unchanged?: { reason_code: string }[] } | null;
  return !!res?.needsYou?.some((n) => n.reason_code === "memory_sync_failed") ||
    !!res?.unchanged?.some((u) => u.reason_code === "memory_central_unreachable");
}

export function startMemoryDaemon(opts: MemoryDaemonOptions): { close: () => void } {
  const { env } = opts;
  let cfg = opts.cfg;
  const clock = opts.clock ?? Date.now;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const watch = opts.watch ?? fsWatch;
  const linux = (opts.platform ?? process.platform) === "linux";
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const pollMs = (c: MemoryConfig) => (c.central.kind === "device" ? c.timing.pollSeconds.hub : c.timing.pollSeconds.remote) * 1000;
  let baseMs = pollMs(cfg);
  let loaded = "";
  const watchers = new Map<string, FSWatcher>();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let heart: ReturnType<typeof setTimeout> | undefined;
  let beatAt = clock();
  let intervalMs = baseMs;
  let scheduledAt = clock();
  let current: Promise<void> | null = null;
  let pending = false;
  let closed = false;

  const once = async () => {
    const ok = await opts.sync().then((r) => !failed(r), () => false);
    intervalMs = ok ? baseMs : Math.min(intervalMs * 2, MAX_BACKOFF_MS);
  };
  const trigger = (): Promise<void> => {
    if (current) {
      pending = true;
      return current;
    }
    current = (async () => {
      do {
        pending = false;
        await once();
      } while (pending && !closed);
    })().finally(() => {
      current = null;
    });
    return current;
  };
  const onChange = () => {
    if (closed) return;
    clearTimer(debounce);
    debounce = setTimer(() => void trigger(), cfg.timing.pushDebounceMs);
  };

  const attach = (path: string, recursive: boolean, base: string, spec: FolderStoreSpec, root: string) => {
    if (watchers.has(path)) return;
    try {
      const w = watch(path, { recursive, persistent: true }, (_e, name) => {
        const rel = name ? relative(root, `${base}/${name}`.replace(/\\/g, "/")) : null;
        if (counts(spec, root, rel)) onChange();
      });
      w.on("error", () => {
        w.close();
        watchers.delete(path);
      });
      watchers.set(path, w);
    } catch {
      // picked up on the next poll tick
    }
  };
  const refresh = () => {
    const want = new Set<string>();
    for (const spec of cfg.stores) {
      if (!spec.enabled || spec.kind !== "folders") continue;
      try {
        const root = expandPath(spec.root, {}, env);
        if (!existsSync(root)) continue;
        want.add(root);
        attach(root, !linux, root, spec, root);
        if (!linux) continue;
        for (const folder of listFolders(spec, env)) {
          want.add(folder);
          attach(folder, false, folder, spec, root);
        }
      } catch {
        // retried on the next poll tick
      }
    }
    for (const [path, w] of watchers) {
      if (want.has(path)) continue;
      w.close();
      watchers.delete(path);
    }
  };

  const reload = () => {
    const next = opts.reload?.();
    if (!next) return;
    const key = JSON.stringify(next);
    if (loaded === "") loaded = JSON.stringify(cfg);
    if (key === loaded) return;
    loaded = key;
    cfg = next;
    baseMs = pollMs(next);
    intervalMs = baseMs;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };

  const schedulePoll = () => {
    if (closed) return;
    clearTimer(poll);
    scheduledAt = clock();
    poll = setTimer(tick, intervalMs);
  };
  const tick = async () => {
    if (clock() - scheduledAt > 2 * intervalMs) {
      clearTimer(debounce);
      intervalMs = baseMs;
    }
    try {
      reload();
      refresh();
      await trigger();
    } catch {
      // the next tick retries
    }
    schedulePoll();
  };

  const beat = () => {
    if (closed) return;
    const now = clock();
    const woke = now - beatAt > 3 * heartbeatMs;
    beatAt = now;
    heart = setTimer(beat, heartbeatMs);
    if (woke) {
      clearTimer(debounce);
      clearTimer(poll);
      intervalMs = baseMs;
      void tick();
    }
  };

  refresh();
  schedulePoll();
  heart = setTimer(beat, heartbeatMs);
  return {
    close() {
      closed = true;
      clearTimer(debounce);
      clearTimer(poll);
      clearTimer(heart);
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}
