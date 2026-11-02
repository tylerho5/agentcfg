import { readFileSync, realpathSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import type { Env } from "../agents/registry.js";
import { checkoutAt, listLibrary } from "../device.js";
import { EditConflictError, editFile, TrackedPathError } from "../fsedit.js";
import { runGit } from "../git.js";
import { NAME, POLICY_FILE } from "../name.js";
import { parsePolicy } from "../policy/parse.js";
import { applyLinks, inside, planLinks } from "../render/links.js";
import { applyOverrides, planOverrides } from "../render/overrides.js";
import { withLock } from "../repo.js";
import { loadState } from "../state.js";
import { readDevice } from "../sync.js";
import { gitPath } from "../worktrees.js";
import { emptyStep, launchCommand, quotePath, type Launch, type Step } from "./launch.js";

export const POST_CHECKOUT = "post-checkout";
export const GIT_HOOK_BUDGET_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
const BEGIN = `# >>> ${NAME} ${POST_CHECKOUT} >>>`;
const END = `# <<< ${NAME} ${POST_CHECKOUT} <<<`;
const RC = `${NAME.replace(/\W/g, "_")}_rc`;
const SH = /^#!\s*\S*\b(sh|bash|dash|zsh|ksh)\b/;

export function postCheckoutBlock(l: Launch, platform: NodeJS.Platform = process.platform): string {
  return [
    BEGIN,
    `${RC}=$?`,
    `if [ "$3" = "1" ] && [ -f ${quotePath(l.cli, platform)} ]; then`,
    `  ${launchCommand(l, ["hook", "git", '"$1"', '"$2"', '"$3"'], platform)} </dev/null >/dev/null 2>&1 || true`,
    "fi",
    `exit $${RC}`,
    END,
  ].join("\n");
}

// null: an existing hook agentcfg cannot safely chain into.
export function chainPostCheckout(current: string | null, block: string): string | null {
  if (current === null || current.trim() === "") return `#!/bin/sh\n${block}\n`;
  const b = current.indexOf(BEGIN);
  const e = current.indexOf(END);
  if (b >= 0 && e > b) return current.slice(0, b) + block + current.slice(e + END.length);
  const first = current.split(/\r?\n/, 1)[0]!;
  if (first.startsWith("#!") && !SH.test(first)) return null;
  if (/^\s*(exit|exec)\b/m.test(current)) return null;
  return `${current}${current.endsWith("\n") ? "" : "\n"}${block}\n`;
}

export async function installGitHook(hooksDir: string, l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  const file = join(hooksDir, POST_CHECKOUT);
  const block = postCheckoutBlock(l, platform);
  let created = false;
  let refused = false;
  try {
    const wrote = await editFile(file, (current) => {
      const next = chainPostCheckout(current, block);
      created = current === null;
      refused = next === null;
      return next ?? undefined;
    });
    if (refused) {
      step.needsYou.push({
        reason_code: "git_hook_unchainable",
        action: `${file} is not a plain sh script ${NAME} can extend; add this line at its end: ${launchCommand(l, ["hook", "git", '"$1"', '"$2"', '"$3"'], platform)} || true`,
      });
    } else if (wrote) {
      if (created) await chmod(file, 0o755);
      step.changed.push({ operation: "hook", item: `git:${POST_CHECKOUT}`, summary: `${created ? "Installed" : "Updated"} the ${POST_CHECKOUT} hook in ${file}` });
    }
  } catch (e) {
    if (!(e instanceof TrackedPathError || e instanceof EditConflictError || (e as NodeJS.ErrnoException).code)) throw e;
    const why = e instanceof TrackedPathError ? "it is tracked by git" : (e as Error).message;
    step.needsYou.push({ reason_code: "git_hook_failed", action: `Could not install the ${POST_CHECKOUT} hook in ${file} (${why}); new worktrees there get skills on the next sync.` });
  }
  return step;
}

export async function installGitHooks(checkouts: string[], l: Launch, platform: NodeJS.Platform = process.platform): Promise<Step> {
  const step = emptyStep();
  const dirs = new Set<string>();
  for (const co of checkouts) {
    try {
      dirs.add(await gitPath(co, "hooks"));
    } catch (e) {
      step.needsYou.push({ reason_code: "git_hook_failed", action: `Could not find the git hooks folder of ${co} (${(e as Error).message}); fix the checkout, then run ${NAME} install-device again.` });
    }
  }
  for (const dir of [...dirs].sort()) {
    const s = await installGitHook(dir, l, platform);
    step.changed.push(...s.changed);
    step.needsYou.push(...s.needsYou);
  }
  return step;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Places links and repo-copy overrides for one worktree from the local clone; no pull, no push.
export async function renderWorktree(cwd: string, env: Env = process.env): Promise<void> {
  const loaded = readDevice();
  if (!("device" in loaded)) return;
  const device = loaded.device;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return;
  const wt = realpathSync(top.stdout);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const r = await withLock(async () => {
      const state = loadState();
      const parsed = parsePolicy(readFileSync(join(device.repo, POLICY_FILE), "utf8"), [...listLibrary(device.repo).keys()]);
      if (parsed.errors.length) return;
      const links = await planLinks(parsed.policy, device, wt, state, env);
      await applyLinks(links.actions.filter((a) => a.kind === "exclude" || inside(wt, a.path)), state, { prefer: device.linkKind });
      const co = await checkoutAt(wt);
      const over = await planOverrides(parsed.policy, device, co, state, env);
      await applyOverrides(over.actions.filter((a) => a.kind !== "json" || inside(wt, a.file)), state);
    });
    if (r !== "busy" || Date.now() > deadline) return;
    await sleep(200);
  }
}

// Acts on a branch checkout from a null previous HEAD: what `git worktree add` passes.
export async function gitHook(args: string[], cwd: string, env: Env = process.env, budgetMs = GIT_HOOK_BUDGET_MS): Promise<void> {
  if (args[2] !== "1" || !/^0+$/.test(args[0] ?? "")) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    renderWorktree(cwd, env).catch(() => undefined),
    new Promise<void>((r) => { timer = setTimeout(r, budgetMs); timer.unref(); }),
  ]);
  clearTimeout(timer);
}
