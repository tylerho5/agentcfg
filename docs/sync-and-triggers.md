# Sync and triggers

A sync brings your skills repo, upstream sources, and every local agent config into agreement in one pass.

## The sync pipeline

```mermaid
flowchart LR
  Pull["1. Pull repo and fetch sources"] --> Adopt["2. Adopt settled skills"]
  Adopt --> Capture["3. Capture native edits"]
  Capture --> Push["4. Commit and push"]
  Push --> Render["5. Render links, MCPs, plugins, overlays"]
```

Sync runs whenever you invoke `agentcfg sync`, whenever a CLI command edits `agentcfg.toml`, and from any background trigger you enabled with `agentcfg install`.

## Background triggers

Each trigger is optional and stored under `[triggers]` in `~/.config/agentcfg/device.toml`:

- **`--git-hooks`** installs a `post-checkout` hook in checkouts under `search_roots` (so new worktrees get their skill links immediately) and a `post-merge` hook (so tracked-file overlays return after a merge pull). Git hooks print nothing and always exit `0`, so a broken sync never blocks a git workflow.
- **`--timer`** schedules a sync every 20 minutes using launchd on macOS, a systemd user timer on Linux, or Task Scheduler on Windows.
- **`--watch`** runs a long-lived watcher that waits for edited config or skill folders to settle before syncing. The watcher also polls the skills repo remote every 30 seconds via `git ls-remote` and syncs when it advances (backing off to 10 minutes while offline), commits library edits once they have been untouched for one minute, and runs the memory sync daemon when a memory repo is configured.

## Locking and failure recovery

A lock prevents overlapping syncs on the same device. If another sync already holds the lock, the new run prints `Sync skipped.` and exits `2` (`status: "refused"` with lock holder `pid` under `--json`).

If the pull cannot proceed because the local skills clone is dirty, ahead, diverged, or offline, `agentcfg` preserves the last known good rendered state and `agentcfg status` reports the reason.

## Checkout discovery

Sync renders every checkout found under `search_roots` plus every checkout previously recorded on this device. Running `agentcfg sync` or `agentcfg sync --here` inside a checkout outside `search_roots` records that checkout so future syncs continue to render it.

Earlier builds triggered sync from every agent session using hooks inside agent settings and a Pi extension. The first `sync` or `install` on a current build removes `agentcfg`'s entries from those files while leaving all other hooks intact.

## Settle windows

Two settle timers keep sync from interrupting work in progress:

- **Skill adoption (10 minutes).** A new skill folder created inside an agent's user skills directory is adopted into the library only after it has been untouched for 10 minutes.
- **Library edits (1 minute).** An edit inside a library skill folder is committed and pushed once the folder has been untouched for one minute. Sync commits only the files it wrote itself, so edits still in progress wait.
