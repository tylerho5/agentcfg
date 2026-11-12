# Protocol and contract checks

These hand-written models check selected sync protocols and the contracts they enforce. TLC explores every ordering of their steps at the finite sizes in each matrix; its state totals count model states, not production runs. Lean proves the finite facts those contracts rest on for every input in its bounds. The mutation checks plant deliberate defects in temporary model copies and require the properties to detect them.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `ClaudeRetry` | A failed Claude replacement is retried rather than captured as a user deny. A pending retry can run while capture is held; after an entry is observed back, a later user removal is captured. | One user-scope location; 1–3 server names; finite CLI failures and held runs. See the matrix for each budget. |
| `ConnectorConvergence` | Stable connector inventories converge, failed queries preserve state, and a device can remove only a connector it introduced. Observing an existing connector does not confer removal authority. | 1–3 devices/connectors (3 only in stable boundary cases), 0–2 failed queries and inventory changes. Git pull/push succeeds and ownership state persists. |
| `SyncLock` | One process at a time is inside the lock's protected section while the lock's owner still answers on this machine; a contender claims only a lock it read as stale; a release deletes only the body it wrote and restores any other with a create that never clobbers; a lock left by a crashed owner is taken over after the lease. | 1–3 contenders, lease 1–2 ticks, the one-hour cap crossed in its own block, a crash inside the section. |
| `ReplayTransaction` | A semantic replay that fails or is killed leaves the branch at the original local commit or names it from a local recovery tag, restores every locally changed library path (a committed deletion stays deleted), never pushes a half-restored tree, and never rebases a commit agentcfg did not write. | 1–3 local commits; one failing or crashing step per run (tag, reset, restore, policy write, commit, push); 1–2 library paths; rollback-fails and foreign-commit runs. See the matrix. |
| `ResultAggregation` (`tla/`) | A run reports a config row applied only when that write landed and changed the destination; a failed or already-matching destination stays at before = after; each applied row is journaled once; completed rows survive a later conflict or a failed commit; a conflict ends in exit 3; and the exit code follows the documented table. A dry run writes nothing. | 2 destinations with 0–2 of them already at the wanted state; 3 failure sets (none, one, all); one outstanding conflict; one dry run. |
| `SkillAdoption` | One adoption keeps at least one complete copy of the skill through the move, a cross-filesystem copy, a refused policy write, a failed link back, a refused ownership save and a crash between any two steps. A copy removes only the destination folder it was creating, a tracked source is never moved, and ownership is recorded only for a link that exists and is reported when it cannot be persisted. | One adoption of one skill per run, or two skills sharing the ownership store; each copy complete, part-way or absent; one failure set and one crash point per run. The sync lock serializes runs. |
| `FileReplace` | A replace publishes the complete old or the complete new content and never a partial file; a value written between the read and the publish is not discarded; a tracked or unverifiable destination is never written; a finished run leaves no temp file; and a run ends by publishing, reporting no change, or reporting a conflict. | One destination file and one writer under the sync lock; `Shape` selects the `editFile` transaction or the document writers `saveState`/`writeAtomic`; bounded concurrent writes, failures and crashes. The guard verdict is fixed per instance, so path resolution and a git index change are outside the model. |
| `PolicyPlacement` (`tla/`) | What each agent actually loads in each checkout equals the policy's resolved visibility: a lever agent keeps its user placement and hides the excluded copy, an agent without one is demoted into the checkout, both reach the same native set, a mismatch that cannot be enforced is reported rather than claimed, a `--here` sync never moves user placement or another checkout and keeps a demoted checkout link, a tracked path is released and re-reported while the rules exclude it, and repeated full syncs settle. | 1–3 agents, 1–2 checkouts, 1–2 items, a lever per kind, tracked paths, tracked lever files, untrusted folders, bounded policy edits, full and partial syncs. See the matrix. |
| `PolicyResolution` (`lean/Model/`) | Proves for every rule set in the bound that visibility is any-matching-give and every-only-must-match and no-matching-deny, that a deny or a retired skill beats grants, that demotion and the per-checkout lever compile to exactly the checkout's resolved set, that the shared family-root guard implies its postcondition, that a plugin override exists only while a plugin provides the item, and that a group (`bundle:`/`source:`) off rule hides every member and only its members. | Two agents, two named repos plus user scope, two items, targets with and without `agents`/`repos`, `*` or one literal repo pattern. Every `.lean` file in `lean/` belongs to the one Lake project; `lean/Model/*.statements` is the frozen record. |
| `OutcomeAlgebra` (`lean/`) | `exitCode` returns 3 for a conflict, 2 for a refusal and the planned exit for a plan, and 1 exactly when a completed result has a needs-you; a render row is applied only for a successful write that changed the state, a failed row keeps before = after, the journal holds one entry per applied row, a merged result keeps the command's applied rows without a duplicate, and a dry run leaves the native state and journal untouched. | Exit table over 5 statuses × needs-you 0–2 × plannedExit {0,2} (plus a `plannedExit = 1` vector); 8 row inputs; 10 composed runs and their 100 ordered merge pairs; 6 machine states for the dry-run sweep. |

Lean models check sequential algebra rather than interleavings. `PolicyReplay` proves, for every item set and delta, that an item revocation composes with the remote's version of the same rule instead of being dropped, that the remote's other items and the local additions survive, and that replaying the same delta twice changes nothing. It covers one rule group over three item names, for rules addressed by a content-derived id; it also refutes the pre-fix decomposition, in which an id-less item edit replayed as "add the new rule, remove the old id" and left the revoked item granted.

An invariant is a property that stays true after every modeled step. A liveness property requires something eventually to happen; the models' fairness assumptions require runnable steps or devices to get a turn. Source mappings, assumptions and omitted branches are in each model's header.

Limits:

- These models do not prove the whole application correct. Native tests check the modeled boundaries against TypeScript, but the models are not generated from the production code.
- Claude cannot distinguish its own pending absence from an entry that was re-added and removed again entirely between observations. Once a run observes the entry back, it clears the old marker. Captured user removals and unobserved user actions are different guarantees.
- An introducing device may withdraw a connector that another device still lists. That other device can re-add it on its next sync. The contract checks removal authority and eventual convergence, not continuous preservation of every device's live inventory during an authorized withdrawal.
- Connector models omit offline/dirty/diverged clones, write failures, semantic git replay, and non-connector external metadata. Claude models omit foreign definitions, credential reads, diagnostics and other locations.
- `SkillAdoption` omits a source change after adopt's re-check and before the rename, a rename onto an existing empty directory, `createDirLink`'s backup and restore leftovers, the policy file's contents, and `linkKey`'s parent-directory normalisation. It does not model a recovery protocol for a crash between the link back and the ownership write; that state is witnessed, not resolved.
- `FileReplace` models each destination as one whole-content version, not bytes, and takes the guard's verdict as fixed per instance, so symlink resolution and a git index change between the check and the publish are outside it. A write that lands between the re-read and the rename cannot be detected before `rename(2)`, and the model states that gap instead of claiming it away. Encodings, `mkdir`, pid, read-only directories and durability (no fsync or directory-entry recovery) are omitted.
- `ReplayTransaction` treats each git command as atomic, models one clone with no competing process (the sync lock is outside it), and treats the op replay as opaque: it checks the transaction's branch, tag and library consistency, not whether a replayed op is correct. `PolicyReplay` covers that algebra for one rule group; it omits file text and TOML formatting, rules with an explicit id (matched by that id, never paired) and the ambiguous several-rules group, where the code refuses the replay instead of dropping the edit.
- Real Windows task execution, Windows capture/render and Codex project MCP loading from a linked worktree remain device checks. The unit tests do not establish those behaviors.
- `SyncLock`'s takeover is remove-then-create: the judgment read and the rename that takes the file are two syscalls, so a lock another process creates between them is the one the rename carries aside. A fourth process that creates in the resulting gap is inside with the displaced holder; TLC reaches that state at `Procs={p,q,r,s} StaleMs=1 LiveMax=2 MaxAge=1`, so the matrix asserts mutual exclusion only at the sizes where three contenders cannot fill the gap. Plain files have no compare-and-delete; the lease is the design's answer, and the matrix records the configuration.
- `SyncLock` decides liveness from `pid` and a per-machine id: a pid reused by an unrelated process keeps a stale lock until that process exits or the one-hour cap passes, and a lock written on another machine (a shared or roamed config directory) is judged by age alone, so two machines with disagreeing clocks can both enter. An unreadable or partial body is judged by mtime, so a lease shorter than the writer's create-to-fill gap could misjudge a live lock; the shipped lease is ten minutes.
- `SyncLock` omits filesystem error paths other than the three the code handles, Windows `rename` and `process.kill(pid, 0)` behaviour, other writers of `sync.lock`, and everything the protected section does, so only the clock decides how long a holder takes.
- `PolicyPlacement` treats "what the agent loads" as a set of item names per (agent, checkout). It models one skill root per agent, not the family/specific root split, and it reduces reports to one per (agent, checkout) pair with no item dimension. Capture, intake, the sync lock, git history and mid-sync write failures are outside it.
- `PolicyResolution` has no arithmetic: visibility and placement are characteristic functions over a two-item universe. Groups (`bundle:`/`source:`) are one group over the two items, and a `source:` id's own token is not modelled; `undefinedMcp`, externals other than the plugin provider, and the `skill:<plugin>:<name>` id form are reduced or omitted. `tests/policy/resolution-vectors.test.ts` runs its printed vectors through the TypeScript resolver.

## Recheck

Install the `agent-formal-verify` skill, set `SKILL_DIR` to its `formal-verify` directory, then run from the repository root:

```sh
export TMPDIR=$(mktemp -d)   # a shared temp dir breaks concurrent TLC runs
bash "$SKILL_DIR/scripts/setup.sh" tla
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ClaudeRetry.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ClaudeRetry.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ConnectorConvergence.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ConnectorConvergence.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ResultAggregation.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ResultAggregation.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/SyncLock.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/SyncLock.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/SkillAdoption.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/SkillAdoption.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/FileReplace.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/FileReplace.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/PolicyPlacement.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/PolicyPlacement.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ReplayTransaction.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ReplayTransaction.mutations"
bash "$SKILL_DIR/scripts/setup.sh" lean "$PWD/lean"
bash "$SKILL_DIR/scripts/lean-check.sh" "$PWD/lean"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/lean/Model/PolicyResolution.mutations"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/lean/Model/PolicyReplay.mutations"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/lean/Model/OutcomeAlgebra.mutations"
npm run typecheck
npm test
```

`elan` must be on `PATH` for the Lean commands (on this Mac it lives in `~/.elan/bin`, so prefix them with `PATH="$HOME/.elan/bin:$PATH"`).

Each command must exit zero. Matrix runs must report all runs and reach checks passed; mutations must report all detected with none uncovered; the Lean checker must print a proof PASS with no `sorry` and no added axiom. No CI job is added by these models.
