# Protocol checks

These hand-written models check selected sync protocols. TLC explores every ordering of their steps at the finite sizes in each matrix. Its state totals count model states, not production runs. The mutation checks plant deliberate defects in temporary model copies and require the properties to detect them.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `ClaudeRetry` | A failed Claude replacement is retried rather than captured as a user deny. A pending retry can run while capture is held; after an entry is observed back, a later user removal is captured. | One user-scope location; 1–3 server names; finite CLI failures and held runs. See the matrix for each budget. |
| `ConnectorConvergence` | Stable connector inventories converge, failed queries preserve state, and a device can remove only a connector it introduced. Observing an existing connector does not confer removal authority. | 1–3 devices/connectors (3 only in stable boundary cases), 0–2 failed queries and inventory changes. Git pull/push succeeds and ownership state persists. |
| `SyncLock` | One process at a time is inside the lock's protected section while the lock's owner still answers on this machine; a contender claims only a lock it read as stale; a release deletes only the body it wrote and restores any other with a create that never clobbers; a lock left by a crashed owner is taken over after the lease. | 1–3 contenders, lease 1–2 ticks, the one-hour cap crossed in its own block, a crash inside the section. |

An invariant is a property that stays true after every modeled step. A liveness property requires something eventually to happen; the models' fairness assumptions require runnable steps or devices to get a turn. Source mappings, assumptions and omitted branches are in each model's header.

Limits:

- These models do not prove the whole application correct. Native tests check the modeled boundaries against TypeScript, but the models are not generated from the production code.
- Claude cannot distinguish its own pending absence from an entry that was re-added and removed again entirely between observations. Once a run observes the entry back, it clears the old marker. Captured user removals and unobserved user actions are different guarantees.
- An introducing device may withdraw a connector that another device still lists. That other device can re-add it on its next sync. The contract checks removal authority and eventual convergence, not continuous preservation of every device's live inventory during an authorized withdrawal.
- Connector models omit offline/dirty/diverged clones, write failures, semantic git replay, and non-connector external metadata. Claude models omit foreign definitions, credential reads, diagnostics and other locations.
- Real Windows task execution, Windows capture/render and Codex project MCP loading from a linked worktree remain device checks. The unit tests do not establish those behaviors.
- `SyncLock`'s takeover is remove-then-create: the judgment read and the rename that takes the file are two syscalls, so a lock another process creates between them is the one the rename carries aside. A fourth process that creates in the resulting gap is inside with the displaced holder; TLC reaches that state at `Procs={p,q,r,s} StaleMs=1 LiveMax=2 MaxAge=1`, so the matrix asserts mutual exclusion only at the sizes where three contenders cannot fill the gap. Plain files have no compare-and-delete; the lease is the design's answer, and the matrix records the configuration.
- `SyncLock` decides liveness from `pid` and a per-machine id: a pid reused by an unrelated process keeps a stale lock until that process exits or the one-hour cap passes, and a lock written on another machine (a shared or roamed config directory) is judged by age alone, so two machines with disagreeing clocks can both enter. An unreadable or partial body is judged by mtime, so a lease shorter than the writer's create-to-fill gap could misjudge a live lock; the shipped lease is ten minutes.
- `SyncLock` omits filesystem error paths other than the three the code handles, Windows `rename` and `process.kill(pid, 0)` behaviour, other writers of `sync.lock`, and everything the protected section does, so only the clock decides how long a holder takes.

## Recheck

Install the `agent-formal-verify` skill, set `SKILL_DIR` to its `formal-verify` directory, then run from the repository root:

```sh
bash "$SKILL_DIR/scripts/setup.sh" tla
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ClaudeRetry.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ClaudeRetry.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ConnectorConvergence.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ConnectorConvergence.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/SyncLock.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/SyncLock.mutations"
npm run typecheck
npm test
```

Each command must exit zero. Matrix runs must report all runs and reach checks passed; mutations must report all detected with none uncovered. No CI job is added by these models.
