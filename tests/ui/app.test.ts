import { render } from "ink-testing-library";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { loadWorkspace, refused, type Workspace } from "../../src/commands/common.js";
import { App } from "../../src/ui/app.js";
import { toggle, USER_SCOPE } from "../../src/ui/model.js";
import { setupCli, type Fixture } from "../helpers/cli-fixture.js";
import { git } from "../helpers/git.js";

let fx: Fixture | undefined;
afterEach(() => fx?.restore());

async function until(frame: () => string | undefined, text: string) {
  for (let i = 0; i < 100 && !frame()?.includes(text); i++) await new Promise((r) => setTimeout(r, 20));
  expect(frame()).toContain(text);
}

it("renders the projects and grid, and space runs the model's toggle invocation", async () => {
  fx = setupCli();
  const ws = (await loadWorkspace(fx.deps)) as Workspace;
  const run = vi.fn(async () => refused("unknown_repo", { unchanged: "Unknown repo: x", needs: "Confirm the repo", next: "Retry" }));
  const app = render(createElement(App, { ws, deps: fx.deps, run }));
  try {
    await until(app.lastFrame, "skill:pr");
    for (const text of ["user scope", "billing", "side-project", "mcp:discord", "Claude", "Codex", "Pi"]) expect(app.lastFrame()).toContain(text);

    app.stdin.write("/");
    await until(app.lastFrame, "/ filter");
    app.stdin.write("skill:pr");
    app.stdin.write("\r");
    await until(app.lastFrame, "[esc] clear");
    expect(app.lastFrame()).not.toContain("mcp:discord");
    app.stdin.write(" ");
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run).toHaveBeenCalledWith(await toggle(ws, USER_SCOPE, "skill:pr", ["claude"]), false);
    await until(app.lastFrame, "Unchanged: Unknown repo: x.");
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
    app.stdin.write("\t");
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 50));
      app.stdin.write("\u001B[B");
    }
    await new Promise((r) => setTimeout(r, 50));
    app.stdin.write("\r");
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
    app.stdin.write(" ");
    await until(app.lastFrame, "Changed: Added target other");
    expect(fx.policy()).toMatch(/other\s*=\s*\{ repos = "github.com\/o\/other" \}/);
    expect(fx.policy()).toContain(`deny = ["skill:pr"]\nto = { repos = "github.com/o/other", agents = ["claude"] }`);
  } finally {
    app.unmount();
  }
});
