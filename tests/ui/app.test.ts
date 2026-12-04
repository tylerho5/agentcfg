import { render } from "ink-testing-library";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { loadWorkspace, refused, result, type Workspace } from "../../src/commands/common.js";
import { NAME } from "../../src/name.js";
import { renderText } from "../../src/output.js";
import { App, commandRunner } from "../../src/ui/app.js";
import { toggle, USER_SCOPE, type Invocation } from "../../src/ui/model.js";
import { setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git } from "../helpers/git.js";

let fx: Fixture | undefined;
afterEach(() => fx?.restore());

type App = ReturnType<typeof render>;
const WAIT = { interval: 5, timeout: 2000 };

// A frame is written at commit; the input handler that sees its state is attached in a passive effect queued behind it.
const effects = () => new Promise((r) => setImmediate(r));

async function until(frame: () => string | undefined, text: string, timeout = WAIT.timeout) {
  await vi.waitFor(() => expect(frame()).toContain(text), { ...WAIT, timeout });
  await effects();
}

async function press(app: App, key: string) {
  const n = app.frames.length;
  app.stdin.write(key);
  await vi.waitFor(() => expect(app.frames.length).toBeGreaterThan(n), WAIT);
  await effects();
}

it("renders the projects and grid, and space runs the model's toggle invocation", async () => {
  fx = setupCli();
  const ws = (await loadWorkspace(fx.deps)) as Workspace;
  const run = vi.fn(async () => refused("unknown_repo", { unchanged: "Unknown repo: x", needs: "Confirm the repo", next: "Retry" }));
  const app = render(createElement(App, { ws, deps: fx.deps, run }));
  try {
    await until(app.lastFrame, "skill:pr");
    for (const text of ["user scope", "billing", "side-project", "mcp:datadog", "Antigravity", "Claude", "Codex", "Pi"]) expect(app.lastFrame()).toContain(text);

    app.stdin.write("/");
    await until(app.lastFrame, "/ filter");
    app.stdin.write("skill:pr");
    app.stdin.write("\r");
    await until(app.lastFrame, "[esc] clear");
    expect(app.lastFrame()).not.toContain("mcp:datadog");
    app.stdin.write(" ");
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run).toHaveBeenCalledWith(await toggle(ws, USER_SCOPE, "skill:pr", ["antigravity"]), false);
    await until(app.lastFrame, "Unchanged: Unknown repo: x.");
  } finally {
    app.unmount();
  }
});

it.each([["y", true], ["\r", false], ["n", false]])("a plan that needs --yes is applied by %j: %s", async (key, applies) => {
  fx = setupCli();
  const ws = (await loadWorkspace(fx.deps)) as Workspace;
  const run = vi.fn(async (_cmd: unknown, yes: boolean) =>
    yes ? result("no_change") : result("planned", { needsYou: [{ reason_code: "confirmation_required", action: "Review this effect" }] }));
  const app = render(createElement(App, { ws, deps: fx.deps, run }));
  try {
    await until(app.lastFrame, "skill:pr");
    await press(app, "\u001B[B");
    await press(app, " ");
    await until(app.lastFrame, "Apply it? [y] yes");
    await press(app, key);
    if (!applies) await until(app.lastFrame, "Cancelled. Nothing was written.");
    else await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2), WAIT);
    expect(run.mock.calls.map((c) => c[1])).toEqual(applies ? [false, true] : [false]);
  } finally {
    app.unmount();
  }
});

it("opens a checkout outside the search roots by typed path, and a toggle there registers its target", async () => {
  fx = setupCli();
  const other = join(fx.home, "elsewhere", "other");
  mkdirSync(other, { recursive: true });
  git(other, "init", "-q", "-b", "main");
  git(other, "remote", "add", "origin", "git@github.com:o/other.git");
  const ws = (await loadWorkspace(fx.deps)) as Workspace;
  const app = render(createElement(App, { ws, deps: fx.deps }));
  try {
    await until(app.lastFrame, "skill:pr");
    await press(app, "\t");
    for (let i = 0; i < 3; i++) await press(app, "\u001B[B");
    await press(app, "\r");
    await until(app.lastFrame, "path: ");
    app.stdin.write(other);
    app.stdin.write("\r");
    await until(app.lastFrame, "other  (github.com/o/other)");
    await until(app.lastFrame, "skill:pr");
    expect(app.lastFrame()).toMatch(/> other/);

    app.stdin.write("/");
    await until(app.lastFrame, "/ filter");
    app.stdin.write("skill:pr");
    app.stdin.write("\r");
    await until(app.lastFrame, "[esc] clear");
    await press(app, "e");
    await until(app.lastFrame, "skill:pr · Claude · other");
    expect(app.lastFrame()).not.toContain("Unknown repo");
    await press(app, "\u001B");
    app.stdin.write(" ");
    // the toggle commits and syncs for real
    await until(app.lastFrame, "Changed: Added target other", 8000);
    expect(fx.policy()).toMatch(/other\s*=\s*\{ repos = "github.com\/o\/other" \}/);
    expect(fx.policy()).toContain(`deny = ["skill:pr"]\nto = { repos = "github.com/o/other", agents = ["claude"] }`);
  } finally {
    app.unmount();
  }
}, 15_000);

it("a toggle that finds the lock held reports busy at once and writes nothing to stderr", async () => {
  fx = setupCli();
  const ws = (await loadWorkspace(fx.deps)) as Workspace;
  writeFileSync(join(fx.home, ".config", NAME, "sync.lock"), JSON.stringify({ pid: 1, host: "x", at: Date.now(), owner: "other" }));
  const stderr = vi.spyOn(process.stderr, "write");
  try {
    const r = await commandRunner(fx.deps)((await toggle(ws, USER_SCOPE, "skill:pr", ["antigravity"])) as Invocation, false);
    expect(renderText(r)).toContain("holds the lock");
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
}, 5000);
