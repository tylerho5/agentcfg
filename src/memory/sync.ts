import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Env } from "../agents/registry.js";
import { needs, note, result } from "../commands/common.js";
import { discoverCheckouts, type Checkout, type Device } from "../device.js";
import { loadState, seenCheckouts } from "../state.js";
import { runCommand, type Runner } from "../exec.js";
import { failure, runGit, type GitResult } from "../git.js";
import { appendJournal, utc, type JournalEvent } from "../journal.js";
import { NAME } from "../name.js";
import { skippedResult, type Change, type NeedsYou, type Result, type Unchanged } from "../output.js";
import { redactUrl } from "../redact.js";
import { classifyRemote, lockHolderPid, remoteReasonLine, withLock } from "../repo.js";
import type { SyncDeps } from "../sync.js";
import { centralUrl, hubNetworkEnv, isHubUnreachable, mirrorDivergedAction } from "./central.js";
import type { MemoryConfig } from "./config.js";
import { conflictPath, copyIn, copyOut, forgetManifest, isNewer, type Collision } from "./copy.js";
import { discover } from "./discover.js";
import { fileHooks } from "./files.js";
import { isExcluded, projectKey } from "./keys.js";
import { mergeFetched, mergeIndex, type ConflictInput, type Resolution } from "./merge.js";
import { isReady, memoryReady, type MemoryReady } from "./ready.js";
import { applyFallback, resolveConflict } from "./resolver.js";
import { loadMemoryState, saveMemoryState } from "./state.js";

export interface MemorySyncDeps extends SyncDeps {
  now?: () => Date;
  beforePush?: () => Promise<void>;
  beforeMirrorPush?: () => Promise<void>;
}

const FETCH_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 30_000;
const PUSH_RETRIES = 3;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const REPORT_COPY_OUT_FAILURES_AFTER = 3;
const STALE_INDEX_LOCK_MS = 2 * 60_000;
const MIRROR_TIMEOUT_MS = 15_000;
const MIRROR_RETRY_MS = 60_000;
const MIRROR_RETRY_MAX_MS = 30 * 60_000;
const MIRROR_REMOTE = "mirror";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Instruction files are agent behavior, not facts: a conflict keeps the newer side and files the other as a conflict copy.
const NO_RESOLVER: Resolution = { kind: "fallback", reason: "instruction files are not merged by the resolver" };
const at = (base: string, rel: string) => join(base, ...rel.split("/"));

function filesIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function must(clone: string, args: string[], configIdentity = false): Promise<GitResult> {
  const r = await runGit(clone, args, { configIdentity });
  if (r.status !== 0) throw failure(args, r);
  return r;
}

async function network(clone: string, args: string[], timeoutMs: number, env?: Env): Promise<GitResult> {
  return runGit(clone, args, env ? { timeoutMs, env } : { timeoutMs }).catch((e: unknown) => ({ status: -1, stdout: "", stderr: message(e) }));
}

async function head(clone: string, ref = "HEAD"): Promise<string | null> {
  const r = await runGit(clone, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout : null;
}

const count = async (clone: string, range: string, ...flags: string[]) =>
  Number((await must(clone, ["rev-list", "--count", ...flags, range])).stdout);

// Only this pass writes the clone and it holds memory.lock, so an old index.lock is from a killed git.
async function clearStaleIndexLock(clone: string): Promise<void> {
  const path = (await must(clone, ["rev-parse", "--git-path", "index.lock"])).stdout;
  const file = isAbsolute(path) ? path : join(clone, path);
  try {
    if (Date.now() - statSync(file).mtimeMs >= STALE_INDEX_LOCK_MS) rmSync(file, { force: true });
  } catch {
    // no lock
  }
}

async function recoverMerge(clone: string): Promise<void> {
  const path = (await must(clone, ["rev-parse", "--git-path", "MERGE_HEAD"])).stdout;
  if (!existsSync(isAbsolute(path) ? path : join(clone, path))) return;
  if ((await runGit(clone, ["merge", "--abort"])).status !== 0) await must(clone, ["reset", "-q", "--merge"]);
}

const NO_EOL_CONVERSION = "* -text";

// Memory is byte-for-byte: a clone that converted line endings would differ from the native files it mirrors.
export async function identify(clone: string, device: string): Promise<void> {
  const local = await runGit(clone, ["config", "--local", "--list"]);
  const cur = new Map(local.stdout.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const));
  const set = async (want: Record<string, string>) => {
    for (const [key, value] of Object.entries(want)) if (cur.get(key) !== value) await must(clone, ["config", key, value]);
  };
  await set({ "user.name": device, "user.email": `${device}@${NAME}` });
  const attrs = (await must(clone, ["rev-parse", "--git-path", "info/attributes"])).stdout;
  const attrsFile = isAbsolute(attrs) ? attrs : join(clone, attrs);
  const attrsText = existsSync(attrsFile) ? readFileSync(attrsFile, "utf8") : "";
  const hasAttr = attrsText.split(/\r?\n/).includes(NO_EOL_CONVERSION);
  const converting = cur.get("core.autocrlf") !== "false" || !hasAttr;
  const born = (await head(clone)) !== null;
  if (converting && born) await commitAll(clone, `${NAME}: memory from ${device}`);
  await set({ "core.autocrlf": "false", "core.safecrlf": "false" });
  if (!converting) return;
  if (!hasAttr) {
    mkdirSync(dirname(attrsFile), { recursive: true });
    writeFileSync(attrsFile, `${attrsText}${attrsText && !attrsText.endsWith("\n") ? "\n" : ""}${NO_EOL_CONVERSION}\n`);
  }
  if (!born) return;
  await must(clone, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "."]);
  await must(clone, ["reset", "-q", "--hard"]);
}

async function commitAll(clone: string, msg: string): Promise<void> {
  await must(clone, ["add", "-A"]);
  const staged = await runGit(clone, ["diff", "--cached", "--quiet"]);
  if (staged.status === 0) return;
  if (staged.status !== 1) throw failure(["diff"], staged);
  await must(clone, ["commit", "-q", "--no-verify", "-m", msg], true);
}

async function pointRemote(clone: string, name: string, url: string): Promise<void> {
  const cur = await runGit(clone, ["remote", "get-url", name]);
  if (cur.status !== 0) await must(clone, ["remote", "add", name, url]);
  else if (cur.stdout !== url) await must(clone, ["remote", "set-url", name, url]);
}

async function sshCommand(clone: string): Promise<string | null> {
  const r = await runGit(clone, ["config", "--get", "core.sshCommand"]);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

function fileConflict(clone: string, c: Collision, device: string, now: Date): string {
  const rel = conflictPath(clone, c.store, c.key, c.file, device, now);
  mkdirSync(dirname(at(clone, rel)), { recursive: true });
  writeFileSync(at(clone, rel), c.clone);
  return rel;
}

const CHECKOUTS_TTL_MS = 5 * 60_000;
interface Checkouts {
  at: number;
  list: () => Promise<Checkout[]>;
  keys: () => Promise<Map<string, string>>;
  // checkouts a session-hook sync recorded on this device, keyed like `keys`
  recorded: () => Promise<Map<string, string>>;
}
const checkouts = new Map<string, Checkouts>();

// One checkout scan serves file-store discovery and the locator; `fresh` is whether this pass rebuilt it.
function cachedCheckouts(device: Device, home: string, nowMs: number): { found: Checkouts; fresh: boolean } {
  const hit = checkouts.get(home);
  if (hit && nowMs - hit.at < CHECKOUTS_TTL_MS) return { found: hit, fresh: false };
  let list: Promise<Checkout[]> | undefined;
  let keys: Promise<Map<string, string>> | undefined;
  let recorded: Promise<Map<string, string>> | undefined;
  const keyed = async (paths: string[]) => {
    const out = new Map<string, string>();
    for (const p of paths) {
      const key = await projectKey(p, home).catch(() => null);
      if (key !== null && !out.has(key)) out.set(key, p);
    }
    return out;
  };
  const found: Checkouts = {
    at: nowMs,
    list: () => (list ??= discoverCheckouts(device).catch(() => [])),
    keys: () => (keys ??= (async () => keyed((await found.list()).map((c) => c.path)))()),
    recorded: () => (recorded ??= (async () => {
      let seen: string[] = [];
      try {
        seen = seenCheckouts(loadState()).map(([, p]) => p).filter((p) => existsSync(p));
      } catch {
        // an unreadable render state leaves only the search_roots checkouts
      }
      return keyed(seen);
    })()),
  };
  checkouts.set(home, found);
  return { found, fresh: true };
}

function locator(cfg: MemoryConfig, env: Env, home: string, { found, fresh }: ReturnType<typeof cachedCheckouts>) {
  const isHome = (key: string) => key === "home" || key.startsWith("home/");
  const usable = (root: string | null) => (root !== null && !isExcluded(root, cfg.excludePaths, env) ? root : null);
  const locate = async (_store: string, key: string): Promise<string | null> => {
    const parts = key.split("/");
    if (parts.includes("..")) return null;
    // render also uses checkouts that session hooks recorded, which search_roots may not cover
    if (parts[0] !== "home") return usable((await found.keys()).get(key) ?? (await found.recorded()).get(key) ?? null);
    const p = join(home, ...parts.slice(1));
    return usable(existsSync(p) ? p : null);
  };
  // file stores sync only into git checkouts under search_roots
  const locateCheckout = async (_store: string, key: string) => usable((await found.keys()).get(key) ?? null);
  return { locate, locateCheckout, retryHeld: (key: string) => fresh || isHome(key) };
}

type Exchange =
  | { state: "ok"; pushed: number; resolved: string[]; fellBack: string[] }
  | { state: "offline" | "failed"; reason: string; resolved: string[]; fellBack: string[]; firstFetch: boolean };

async function exchange(
  clone: string,
  remote: string,
  resolve: (c: ConflictInput) => ReturnType<typeof resolveConflict>,
  fallback: (c: ConflictInput) => string,
  indexes: Record<string, string | null>,
  beforePush?: () => Promise<void>,
  env?: Env,
): Promise<Exchange> {
  const tracking = `refs/remotes/${remote}/main`;
  const resolved: string[] = [];
  const fellBack: string[] = [];
  const stop = (r: GitResult, rejected = false, firstFetch = false): Exchange => {
    const reason = r.stderr.trim() || `git exited ${r.status}`;
    return { state: !rejected && classifyRemote(reason) === "offline" ? "offline" : "failed", reason, resolved, fellBack, firstFetch };
  };
  let rejected: GitResult | null = null;
  for (let attempt = 0; attempt <= PUSH_RETRIES; attempt++) {
    const fetched = await network(clone, ["fetch", "-q", "--prune", remote], FETCH_TIMEOUT_MS, env);
    if (fetched.status !== 0) return stop(fetched, false, attempt === 0);
    if ((await head(clone, tracking)) !== null) {
      if ((await head(clone)) === null) await must(clone, ["checkout", "-q", "-B", "main", tracking]);
      const merged = await mergeFetched(clone, tracking, resolve, fallback, indexes);
      resolved.push(...merged.resolved);
      fellBack.push(...merged.fellBack.filter(Boolean));
    }
    if ((await head(clone)) === null) return { state: "ok", pushed: 0, resolved, fellBack };
    const ahead = (await head(clone, tracking)) === null ? await count(clone, "HEAD") : await count(clone, `${tracking}..HEAD`);
    if (ahead === 0) return { state: "ok", pushed: 0, resolved, fellBack };
    await beforePush?.();
    const pushed = await network(clone, ["push", "-q", remote, "HEAD:refs/heads/main"], PUSH_TIMEOUT_MS, env);
    if (pushed.status === 0) return { state: "ok", pushed: ahead, resolved, fellBack };
    if (classifyRemote(pushed.stderr) !== "non_fast_forward") return stop(pushed);
    rejected = pushed;
  }
  return stop(rejected!, true);
}

async function pass(ready: MemoryReady, deps: MemorySyncDeps): Promise<Result> {
  const { device, repo: clone, cfg } = ready;
  const now = deps.now ?? deps.clock ?? (() => new Date());
  const env: Env = { ...(deps.env ?? process.env), AGENTCFG_MEMORY_REPO: clone };
  const run: Runner = deps.run ?? runCommand;
  const self = device.device;
  const state = loadMemoryState();
  const changed: Change[] = [];
  const unchanged: Unchanged[] = [];
  const needsYou: NeedsYou[] = [];
  const fellBack: string[] = [];
  let resolved = 0;
  let pushed = 0;
  let pulled = 0;
  let oldHead: string | null = null;
  let failed: string | null = null;
  let offline = false;
  let onMirror = false;
  const storeErrors = new Map<string, string[]>();
  const unchecked = new Map<string, string>();
  const skip = (id: string, error: string) => storeErrors.set(id, [...(storeErrors.get(id) ?? []), error]);

  try {
    await clearStaleIndexLock(clone);
    await recoverMerge(clone);
    await identify(clone, self);
    const home = env.HOME ?? env.USERPROFILE ?? homedir();
    const scan = cachedCheckouts(device, home, now().getTime());
    const found = await discover(cfg, state, env, now(), scan.found.list);
    for (const s of found.skipped) if (!s.absent) skip(s.id, s.error);
    for (const u of found.unchecked) unchecked.set(u.folder, u.store);
    const absent = new Set(found.skipped.filter((s) => s.absent).map((s) => s.id));
    const specs = cfg.stores.filter((s) => s.enabled && !storeErrors.has(s.id) && !absent.has(s.id));

    oldHead = await head(clone);
    for (const [id, sha] of Object.entries(state.copiedHead)) {
      if ((await head(clone, sha)) !== null) continue;
      delete state.copiedHead[id];
      forgetManifest(state, cfg.stores.find((s) => s.id === id) ?? { id, kind: "folders" });
    }
    const collide = async (c: Collision): Promise<string | null> => {
      const spec = specs.find((s) => s.id === c.store);
      if (spec?.kind === "folders" && c.file === spec.index) {
        const dirs = [
          at(clone, `${c.store}/${c.key}`),
          ...Object.values(state.folders).filter((f) => f.store === c.store && f.key === c.key && f.status === "mapped").map((f) => f.folder),
        ];
        return mergeIndex(c.native ?? "", c.clone, new Set(dirs.flatMap(filesIn)));
      }
      const last = await runGit(clone, ["log", "-1", "--format=%an|%aI", "--", `${c.store}/${c.key}/${c.file}`]);
      const cut = last.stdout.lastIndexOf("|");
      const known = last.status === 0 && cut > 0;
      const theirsTime = known ? last.stdout.slice(cut + 1) : now().toISOString();
      const input: ConflictInput = {
        store: c.store, key: c.key, file: c.file, base: null, ours: c.native, theirs: c.clone,
        oursDevice: self, theirsDevice: known ? last.stdout.slice(0, cut) : "unknown",
        oursTime: new Date(c.nativeTime ?? now().getTime()).toISOString(), theirsTime,
      };
      const res = spec?.kind === "files" ? NO_RESOLVER : await resolveConflict(input, cfg.resolver, run);
      if (res.kind === "merged") return res.text;
      if (res.kind === "deleted") return null;
      if (c.native === null || c.nativeTime === null || !known || isNewer(c.nativeTime, Date.parse(theirsTime))) {
        fellBack.push(fileConflict(clone, c, input.theirsDevice, now()));
        return c.native;
      }
      fellBack.push(fileConflict(clone, { ...c, clone: c.native }, self, now()));
      return c.clone;
    };
    const lastChanged = async (path: string) => {
      const r = await runGit(clone, ["log", "-1", "--format=%aI", "--", path]);
      return r.status === 0 && r.stdout ? Date.parse(r.stdout) : null;
    };
    const hadVersion = async (path: string, data: Buffer) => {
      const id = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
      const r = await runGit(clone, ["log", "-m", "--format=", "--raw", "--no-abbrev", "--no-renames", "--", path]);
      return r.status === 0 && r.stdout.split(/\s+/).includes(id);
    };
    const links = new Set<string>();
    const copiedIn = new Set<string>();
    for (const spec of specs) {
      try {
        const copied = await copyIn(clone, [spec], state, now(), self, collide, { lastChanged, hadVersion });
        for (const p of [...copied.changed, ...copied.conflicts]) copiedIn.add(p);
        for (const l of copied.linked) links.add(l);
        fellBack.push(...copied.conflicts);
        for (const e of copied.emptied ?? []) {
          needsYou.push(needs("memory_folder_emptied", `${e.folders.join(", ")} lost all ${e.files} memory files it had synced, so ${NAME} kept them in the clone and wrote them back instead of deleting them everywhere; to delete them, remove ${e.store}/${e.key} from ${clone} and run ${NAME} memory sync`, { agent: e.store, scope: e.folders[0] }));
        }
      } catch (e) {
        skip(spec.id, `copy in failed: ${message(e)}`);
      }
    }
    await commitAll(clone, `${NAME}: memory from ${self}`);
    const localHead = await head(clone);

    await pointRemote(clone, "origin", centralUrl(cfg, self, env));
    const resolveWith = (input: ConflictInput) =>
      cfg.stores.some((s) => s.id === input.store && s.kind === "files") ? Promise.resolve(NO_RESOLVER) : resolveConflict(input, cfg.resolver, run);
    const fallbackWith = (input: ConflictInput) => applyFallback(clone, input, self, now());
    const indexes = Object.fromEntries(cfg.stores.map((s) => [s.id, s.kind === "folders" ? s.index : null]));
    const hubEnv = hubNetworkEnv(cfg, self, process.env, cfg.mirrorFallback ? await sshCommand(clone) : null);
    const ex = await exchange(clone, "origin", resolveWith, fallbackWith, indexes, deps.beforePush, hubEnv);
    const tryMirror = cfg.mirrorFallback && cfg.mirror && cfg.central.kind === "device" && cfg.central.device !== self
      && ex.state === "offline" && ex.firstFetch && isHubUnreachable(ex.reason);
    let viaMirror: Exchange | null = null;
    if (tryMirror) {
      await pointRemote(clone, MIRROR_REMOTE, cfg.mirror!);
      const tracking = `refs/remotes/${MIRROR_REMOTE}/main`;
      const recent = state.usingMirror !== undefined && state.mirrorFetchedAt !== undefined
        && now().getTime() - Date.parse(state.mirrorFetchedAt) < cfg.mirrorFallback!.pollSeconds * 1000
        && (await head(clone, tracking)) !== null && (await count(clone, `${tracking}..HEAD`)) === 0;
      if (recent) onMirror = true;
      else {
        viaMirror = await exchange(clone, MIRROR_REMOTE, resolveWith, fallbackWith, indexes, deps.beforePush)
          .catch((e: unknown): Exchange => ({ state: "failed", reason: message(e), resolved: [], fellBack: [], firstFetch: false }));
        onMirror = viaMirror.state === "ok";
      }
    }
    const used = viaMirror ?? ex;
    resolved = used.resolved.length;
    fellBack.push(...used.fellBack);
    const bare = centralUrl(cfg, self, env);
    const isHub = cfg.central.kind === "device" && cfg.central.device === self;
    const mirrorBackoff = (reason: string) => {
      const retry = state.mirrorRetry;
      const delayMs = retry ? Math.min(retry.delayMs * 2, MIRROR_RETRY_MAX_MS) : MIRROR_RETRY_MS;
      state.mirrorRetry = { at: new Date(now().getTime() + delayMs).toISOString(), delayMs };
      unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} (${remoteReasonLine(reason)}); the next try is at ${state.mirrorRetry.at}`));
    };
    let mirrorMerged = 0;
    const diverged = (url: string, reason: string) => {
      state.mirrorDiverged = { at: utc(now()), reason };
      state.mirrorRetry = { at: new Date(now().getTime() + MIRROR_RETRY_MS).toISOString(), delayMs: MIRROR_RETRY_MS };
      needsYou.push(needs("memory_mirror_diverged", mirrorDivergedAction(url, bare, reason)));
    };
    const reconcileMirror = async (url: string, pollSeconds: number): Promise<void> => {
      const mirrorMain = `refs/remotes/${MIRROR_REMOTE}/main`;
      const retry = state.mirrorRetry;
      if (retry && now().getTime() < Date.parse(retry.at)) {
        if (state.mirrorDiverged) needsYou.push(needs("memory_mirror_diverged", mirrorDivergedAction(url, bare, state.mirrorDiverged.reason)));
        else unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} on the last try; the next try is at ${retry.at}`));
        return;
      }
      const fetchedAt = state.mirrorFetchedAt;
      const due = fetchedAt === undefined || now().getTime() - Date.parse(fetchedAt) >= pollSeconds * 1000
        || (await head(bare, "refs/heads/main")) !== state.mirroredHead;
      if (!due) return;
      let rejected = "";
      for (let attempt = 0; attempt <= PUSH_RETRIES; attempt++) {
        await pointRemote(clone, MIRROR_REMOTE, url);
        const fetched = await network(clone, ["fetch", "-q", "--prune", MIRROR_REMOTE], MIRROR_TIMEOUT_MS);
        if (fetched.status !== 0) return mirrorBackoff(fetched.stderr.trim() || `git exited ${fetched.status}`);
        state.mirrorFetchedAt = utc(now());
        const theirs = await head(clone, mirrorMain);
        if (theirs !== null && (await head(clone)) !== null && (await runGit(clone, ["merge-base", "--is-ancestor", theirs, "HEAD"])).status !== 0) {
          if ((await runGit(clone, ["merge-base", "HEAD", mirrorMain])).status === 1) return diverged(url, "it shares no history with the hub");
          const commits = await count(clone, `HEAD..${mirrorMain}`, "--no-merges");
          let m: Awaited<ReturnType<typeof mergeFetched>>;
          try {
            m = await mergeFetched(clone, mirrorMain, resolveWith, fallbackWith, indexes);
          } catch (e) {
            return diverged(url, remoteReasonLine(message(e)));
          }
          delete state.mirrorDiverged;
          mirrorMerged += commits;
          resolved += m.resolved.length;
          fellBack.push(...m.fellBack.filter(Boolean));
          const again = await exchange(clone, "origin", resolveWith, fallbackWith, indexes, undefined, hubEnv);
          resolved += again.resolved.length;
          fellBack.push(...again.fellBack);
          if (again.state !== "ok") return mirrorBackoff(again.reason);
          pushed += again.pushed;
        } else delete state.mirrorDiverged;
        const bareMain = await head(bare, "refs/heads/main");
        if (bareMain === null) return;
        if (bareMain === theirs) {
          state.mirroredHead = bareMain;
          delete state.mirrorRetry;
          return;
        }
        await deps.beforeMirrorPush?.();
        const r = await network(bare, ["push", "-q", url, "refs/heads/main:refs/heads/main"], MIRROR_TIMEOUT_MS);
        if (r.status === 0) {
          state.mirroredHead = bareMain;
          delete state.mirrorRetry;
          return;
        }
        if (classifyRemote(r.stderr) !== "non_fast_forward") return mirrorBackoff(r.stderr.trim() || `git exited ${r.status}`);
        rejected = r.stderr.trim();
      }
      mirrorBackoff(rejected);
    };
    if (ex.state === "ok" && isHub && cfg.mirror && cfg.mirrorFallback) {
      await reconcileMirror(cfg.mirror, cfg.mirrorFallback.pollSeconds).catch(async (e: unknown) => {
        await recoverMerge(clone).catch(() => undefined);
        mirrorBackoff(message(e));
      });
      if (mirrorMerged) unchanged.push(note("memory_mirror_merged", `Merged ${mirrorMerged} memory commit${mirrorMerged === 1 ? "" : "s"} from the mirror ${redactUrl(cfg.mirror)}`));
    }
    const newHead = await head(clone);
    if (newHead !== null && newHead !== localHead) pulled = await count(clone, localHead ? `${localHead}..HEAD` : "HEAD", "--no-merges");
    const ts = utc(now());
    if (ex.state === "ok") {
      pushed += ex.pushed;
      state.lastSync.pull = ts;
      state.lastSync.push = ts;
      for (const s of specs) state.lastSync.byStore[s.id] = ts;
      delete state.usingMirror;
    } else if (onMirror) {
      if (viaMirror?.state === "ok") {
        pushed += viaMirror.pushed;
        state.usingMirror ??= { since: ts };
        state.mirrorFetchedAt = ts;
        state.lastSync.pull = ts;
        state.lastSync.push = ts;
        for (const s of specs) state.lastSync.byStore[s.id] = ts;
      }
      const hub = cfg.central.kind === "device" ? cfg.central.device : "";
      unchanged.push(note("memory_using_mirror", `The hub ${hub} could not be reached (${remoteReasonLine(ex.reason)}); memory synced through the mirror ${redactUrl(cfg.mirror!)} instead, and the next sync tries the hub first`));
    } else if (ex.state === "offline") {
      offline = true;
      unchanged.push(note("memory_central_unreachable", `The central memory store could not be reached (${remoteReasonLine(ex.reason)}); local memory commits stay in ${clone} and the next sync retries`));
      if (viaMirror && viaMirror.state !== "ok") {
        unchanged.push(note("memory_mirror_unreachable", `The mirror ${redactUrl(cfg.mirror!)} could not be used either (${remoteReasonLine(viaMirror.reason)}); local memory commits stay in ${clone} and the next sync retries`));
      }
    } else {
      failed = `could not exchange memory with the central store (${remoteReasonLine(ex.reason)})`;
    }
    if (!onMirror) delete state.usingMirror;

    const diffs = new Map<string, Promise<string[]>>();
    const changedSince = (base: string) => {
      if (newHead === null) return Promise.resolve([]);
      if (!diffs.has(base)) diffs.set(base, must(clone, ["diff", "--name-only", "--no-renames", "-z", base, newHead]).then((r) => r.stdout.split("\0")));
      return diffs.get(base)!;
    };
    const { locate, locateCheckout, retryHeld } = locator(cfg, env, home, scan);
    const out = { written: [] as string[], skipped: [] as string[], held: [] as string[], failed: [] as string[] };
    const stuck: NeedsYou[] = [];
    for (const spec of specs) {
      try {
        const base = state.copiedHead[spec.id] ?? EMPTY_TREE;
        const paths = [...new Set([...(await changedSince(base)), ...copiedIn])].filter((p) => p.startsWith(`${spec.id}/`));
        const r = spec.kind === "files"
          ? await copyOut(clone, paths, [spec], state, env, locateCheckout, retryHeld, fileHooks(spec, env, (f) => unchecked.set(f, spec.id)))
          : await copyOut(clone, paths, [spec], state, env, locate, retryHeld);
        out.written.push(...r.written);
        out.skipped.push(...r.skipped);
        out.held.push(...r.held);
        for (const l of r.linked) links.add(l);
        for (const m of r.mismatched) {
          stuck.push(needs("memory_key_mismatch", `Memory folder ${m.folder} syncs under key ${m.other} on this device and under key ${m.key} on another; give the project the same git remote (or none) on every device so both use one key, then run ${NAME} memory sync`, { agent: spec.id, scope: m.folder }));
        }
        const prior = state.copyOutFailures[spec.id] ?? {};
        const counts: Record<string, number> = {};
        for (const { file, error } of r.failed) {
          counts[file] = (prior[file] ?? 0) + 1;
          if (counts[file] < REPORT_COPY_OUT_FAILURES_AFTER) out.failed.push(file);
          else stuck.push(needs("memory_copy_out_failed", `Memory file ${file} could not be written on ${counts[file]} syncs in a row (${error}); make it writable or close what holds it, then run ${NAME} memory sync`, { agent: spec.id, scope: file }));
        }
        if (r.failed.length) state.copyOutFailures[spec.id] = counts;
        else {
          delete state.copyOutFailures[spec.id];
          if (newHead !== null) state.copiedHead[spec.id] = newHead;
        }
      } catch (e) {
        skip(spec.id, `copy out failed: ${message(e)}`);
      }
    }
    if (out.written.length) changed.push({ operation: "copy_out", item: "memory", summary: `Wrote ${out.written.length} memory file${out.written.length === 1 ? "" : "s"} to native folders` });
    if (out.skipped.length) unchanged.push(note("memory_native_edited", `Native memory files changed during the sync and were left for the next sync: ${out.skipped.join(", ")}`, out.skipped));
    needsYou.push(...stuck);
    if (out.failed.length) unchanged.push(note("memory_copy_out_failed", `Could not write these native memory files; the next sync retries: ${out.failed.join(", ")}`, out.failed));
    for (const [folder, store] of unchecked) {
      needsYou.push(needs("memory_tracked_check_failed", `Could not check which instruction files git tracks in ${folder}, so they were left alone; fix the checkout, then run ${NAME} memory sync`, { agent: store, scope: folder }));
    }
    if (links.size) unchanged.push(note("memory_symlink_skipped", `Symlinks in memory folders or the clone were skipped: ${[...links].join(", ")}`, [...links]));
    if (out.held.length) unchanged.push(note("memory_held", `Memory for projects not on this device stays in the clone: ${out.held.join(", ")}`, out.held));
    if (pushed) changed.push({ operation: "push", item: "memory", summary: `Pushed ${pushed} memory commit${pushed === 1 ? "" : "s"} to ${viaMirror?.state === "ok" ? "the mirror" : "the central store"}` });
    if (fellBack.length) unchanged.push(note("memory_conflict_copy", `Conflicting memory was kept as conflict copies: ${fellBack.join(", ")}`, fellBack));

    if (ex.state === "ok" && isHub && cfg.mirror && !cfg.mirrorFallback) {
      const main = await head(bare, "refs/heads/main");
      const retry = state.mirrorRetry;
      if (main !== null && main !== state.mirroredHead) {
        if (retry && now().getTime() < Date.parse(retry.at)) {
          unchanged.push(note("memory_mirror_failed", `Could not mirror ${bare} on the last try; the next try is at ${retry.at}`));
        } else {
          const r = await network(bare, ["push", "-q", "--mirror", cfg.mirror], MIRROR_TIMEOUT_MS);
          if (r.status === 0) {
            state.mirroredHead = main;
            delete state.mirrorRetry;
          } else mirrorBackoff(r.stderr);
        }
      }
    }
  } catch (e) {
    failed = message(e);
  }

  try {
    const blocked = saveMemoryState(state);
    if (blocked) needsYou.push(blocked);
  } catch (e) {
    failed ??= `could not save ${state.file} (${message(e)})`;
  }
  for (const [id, errors] of storeErrors) {
    needsYou.push(needs("memory_store_skipped", `Memory store ${id} was skipped (${errors.join("; ")}); fix it, then run ${NAME} memory sync`, { agent: id }));
  }
  if (failed) needsYou.push(needs("memory_sync_failed", `Memory sync failed: ${failed}; fix it, then run ${NAME} memory sync`));

  if (pushed || pulled || resolved || fellBack.length || failed) {
    const event: JournalEvent & { pushed: number; pulled: number; resolved: number; fellBack: number } = {
      timestamp: utc(now()), event: "memory_sync", item: "memory", agent: "all", scope: `device:${self}`, layer: "memory",
      before: oldHead ?? "", after: (await head(clone).catch(() => null)) ?? "",
      reason_code: failed ? "memory_sync_failed" : offline ? "memory_central_unreachable" : onMirror ? "memory_using_mirror" : null,
      pushed, pulled, resolved, fellBack: fellBack.length,
    };
    const blocked = appendJournal([event]);
    if (blocked) needsYou.push(blocked);
  }

  return result(changed.length ? "applied" : "no_change", {
    changed, unchanged, needsYou,
    effectNote: "Memory files only. No agent config changed.",
    ...(changed.length ? {} : { changedText: "Nothing." }),
    next: failed ? [`Run ${NAME} memory sync again once fixed`] : [],
  });
}

export async function memorySync(deps: MemorySyncDeps = {}): Promise<Result> {
  const ready = memoryReady();
  if (!isReady(ready)) return ready;
  const r = await withLock(() => pass(ready, deps), { name: "memory.lock" }).catch((e: unknown) =>
    result("no_change", { changedText: "Nothing.", needsYou: [needs("memory_sync_failed", `Memory sync failed: ${message(e)}; fix it, then run ${NAME} memory sync`)] }));
  if (r === "busy") return skippedResult("memory_sync_busy", "memory sync", lockHolderPid({ name: "memory.lock" }));
  return r;
}
