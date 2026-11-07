# Protocol checks

These hand-written models check selected sync protocols and the algebra their stage outcomes compose into. TLC explores every ordering of the protocol steps at the finite sizes in each matrix; Lean proves the finite result laws for every input. TLC's state totals count model states, not production runs. The mutation checks plant deliberate defects in temporary model copies and require the properties to detect them.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `ClaudeRetry` | A failed Claude replacement is retried rather than captured as a user deny. A pending retry can run while capture is held; after an entry is observed back, a later user removal is captured. | One user-scope location; 1–3 server names; finite CLI failures and held runs. See the matrix for each budget. |
| `ConnectorConvergence` | Stable connector inventories converge, failed queries preserve state, and a device can remove only a connector it introduced. Observing an existing connector does not confer removal authority. | 1–3 devices/connectors (3 only in stable boundary cases), 0–2 failed queries and inventory changes. Git pull/push succeeds and ownership state persists. |
| `ResultAggregation` (`tla/`) | A run reports a config row applied only when that write landed and changed the destination; a failed or already-matching destination stays at before = after; each applied row is journaled once; completed rows survive a later conflict or a failed commit; a conflict ends in exit 3; and the exit code follows the documented table. A dry run writes nothing. | 2 destinations with 0–2 of them already at the wanted state; 3 failure sets (none, one, all); one outstanding conflict; one dry run. |
| `SkillAdoption` | One adoption keeps at least one complete copy of the skill through the move, a cross-filesystem copy, a refused policy write, a failed link back, a refused ownership save and a crash between any two steps. A copy removes only the destination folder it was creating, a tracked source is never moved, and ownership is recorded only for a link that exists and is reported when it cannot be persisted. | One adoption of one skill per run, or two skills sharing the ownership store; each copy complete, part-way or absent; one failure set and one crash point per run. The sync lock serializes runs. |
| `FileReplace` | A replace publishes the complete old or the complete new content and never a partial file; a value written between the read and the publish is not discarded; a tracked or unverifiable destination is never written; a finished run leaves no temp file; and a run ends by publishing, reporting no change, or reporting a conflict. | One destination file and one writer under the sync lock; `Shape` selects the `editFile` transaction or the document writers `saveState`/`writeAtomic`; bounded concurrent writes, failures and crashes. The guard verdict is fixed per instance, so path resolution and a git index change are outside the model. |
| `OutcomeAlgebra` (`lean/`) | `exitCode` returns 3 for a conflict, 2 for a refusal and the planned exit for a plan, and 1 exactly when a completed result has a needs-you; a render row is applied only for a successful write that changed the state, a failed row keeps before = after, the journal holds one entry per applied row, a merged result keeps the command's applied rows without a duplicate, and a dry run leaves the native state and journal untouched. | Exit table over 5 statuses × needs-you 0–2 × plannedExit {0,2} (plus a `plannedExit = 1` vector); 8 row inputs; 10 composed runs and their 100 ordered merge pairs; 6 machine states for the dry-run sweep. |

An invariant is a property that stays true after every modeled step. A liveness property requires something eventually to happen; the models' fairness assumptions require runnable steps or devices to get a turn. Source mappings, assumptions and omitted branches are in each model's header.

Limits:

- These models do not prove the whole application correct. Native tests check the modeled boundaries against TypeScript, but the models are not generated from the production code. `OutcomeAlgebra` states the exit table and the render-row laws for every input under its hypotheses; the production `exitCode` is compared against its printed vectors in `tests/a14-exit-code-vectors.test.ts`. Its `exitCode_planned` theorem carries the hypothesis `plannedExit ∈ {0,2}`, which is what `planned()` emits for an item command; `sync --dry-run` sets `plannedExit = 1` when its preview lists a needs-you (`src/status.ts:398`), and the model records that input as a vector without proving it. Its merge law keys on `layer|item|agent|scope`, as production does, and `merge_no_duplicate` assumes each input has no repeated applied key (a `policy` and a `config` row for one item share an item id). Sync's per-destination render outcome (one failed flag for a whole destination) is not modelled: the item-level effect rows that `refineConfig()` maps it onto are.
- Claude cannot distinguish its own pending absence from an entry that was re-added and removed again entirely between observations. Once a run observes the entry back, it clears the old marker. Captured user removals and unobserved user actions are different guarantees.
- An introducing device may withdraw a connector that another device still lists. That other device can re-add it on its next sync. The contract checks removal authority and eventual convergence, not continuous preservation of every device's live inventory during an authorized withdrawal.
- Connector models omit offline/dirty/diverged clones, write failures, semantic git replay, and non-connector external metadata. Claude models omit foreign definitions, credential reads, diagnostics and other locations.
- `SkillAdoption` omits a source change after adopt's re-check and before the rename, a rename onto an existing empty directory, `createDirLink`'s backup and restore leftovers, the policy file's contents, and `linkKey`'s parent-directory normalisation. It does not model a recovery protocol for a crash between the link back and the ownership write; that state is witnessed, not resolved.
- `FileReplace` models each destination as one whole-content version, not bytes, and takes the guard's verdict as fixed per instance, so symlink resolution and a git index change between the check and the publish are outside it. A write that lands between the re-read and the rename cannot be detected before `rename(2)`, and the model states that gap instead of claiming it away. Encodings, `mkdir`, pid, read-only directories and durability (no fsync or directory-entry recovery) are omitted.
- Real Windows task execution, Windows capture/render and Codex project MCP loading from a linked worktree remain device checks. The unit tests do not establish those behaviors.

## Recheck

Install the `agent-formal-verify` skill, set `SKILL_DIR` to its `formal-verify` directory, put elan on `PATH` (for example `export PATH="$HOME/.elan/bin:$PATH"`), then run from the repository root:

```sh
bash "$SKILL_DIR/scripts/setup.sh" tla
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ClaudeRetry.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ClaudeRetry.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ConnectorConvergence.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ConnectorConvergence.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ResultAggregation.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ResultAggregation.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/SkillAdoption.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/SkillAdoption.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/FileReplace.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/FileReplace.mutations"
bash "$SKILL_DIR/scripts/setup.sh" lean "$PWD/lean"
bash "$SKILL_DIR/scripts/lean-check.sh" "$PWD/lean"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/lean/Model/OutcomeAlgebra.mutations"
npm run typecheck
npm test
```

Each command must exit zero. Matrix runs must report all runs and reach checks passed; mutations must report all detected with none uncovered. No CI job is added by these models.
