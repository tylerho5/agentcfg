# Protocol checks

These hand-written models check selected sync protocols. TLC explores every ordering of their steps at the finite sizes in each matrix. Its state totals count model states, not production runs. The mutation checks plant deliberate defects in temporary model copies and require the properties to detect them.

| Model | Code guarantee | Boundaries |
|---|---|---|
| `ClaudeRetry` | A failed Claude replacement is retried rather than captured as a user deny. A pending retry can run while capture is held; after an entry is observed back, a later user removal is captured. | One user-scope location; 1–3 server names; finite CLI failures and held runs. See the matrix for each budget. |
| `ConnectorConvergence` | Stable connector inventories converge, failed queries preserve state, and a device can remove only a connector it introduced. Observing an existing connector does not confer removal authority. | 1–3 devices/connectors (3 only in stable boundary cases), 0–2 failed queries and inventory changes. Git pull/push succeeds and ownership state persists. |
| `ReplayTransaction` | A semantic replay that fails or is killed leaves the branch at the original local commit or names it from a local recovery tag, restores every locally changed library path (a committed deletion stays deleted), never pushes a half-restored tree, and never rebases a commit agentcfg did not write. | 1–3 local commits; one failing or crashing step per run (tag, reset, restore, policy write, commit, push); 1–2 library paths; rollback-fails and foreign-commit runs. See the matrix. |

Lean models check sequential algebra rather than interleavings. `PolicyReplay` proves, for every item set and delta, that an item revocation composes with the remote's version of the same rule instead of being dropped, that the remote's other items and the local additions survive, and that replaying the same delta twice changes nothing. It covers one rule group over three item names, for rules addressed by a content-derived id; it also refutes the pre-fix decomposition, in which an id-less item edit replayed as "add the new rule, remove the old id" and left the revoked item granted.

An invariant is a property that stays true after every modeled step. A liveness property requires something eventually to happen; the models' fairness assumptions require runnable steps or devices to get a turn. Source mappings, assumptions and omitted branches are in each model's header.

Limits:

- These models do not prove the whole application correct. Native tests check the modeled boundaries against TypeScript, but the models are not generated from the production code.
- Claude cannot distinguish its own pending absence from an entry that was re-added and removed again entirely between observations. Once a run observes the entry back, it clears the old marker. Captured user removals and unobserved user actions are different guarantees.
- An introducing device may withdraw a connector that another device still lists. That other device can re-add it on its next sync. The contract checks removal authority and eventual convergence, not continuous preservation of every device's live inventory during an authorized withdrawal.
- Connector models omit offline/dirty/diverged clones, write failures, semantic git replay, and non-connector external metadata. Claude models omit foreign definitions, credential reads, diagnostics and other locations.
- `ReplayTransaction` treats each git command as atomic, models one clone with no competing process (the sync lock is outside it), and treats the op replay as opaque: it checks the transaction's branch, tag and library consistency, not whether a replayed op is correct. `PolicyReplay` covers that algebra for one rule group; it omits file text and TOML formatting, rules with an explicit id (matched by that id, never paired) and the ambiguous several-rules group, where the code refuses the replay instead of dropping the edit.
- Real Windows task execution, Windows capture/render and Codex project MCP loading from a linked worktree remain device checks. The unit tests do not establish those behaviors.

## Recheck

Install the `agent-formal-verify` skill, set `SKILL_DIR` to its `formal-verify` directory, then run from the repository root:

```sh
export TMPDIR=$(mktemp -d)   # a shared temp dir breaks concurrent TLC runs
bash "$SKILL_DIR/scripts/setup.sh" tla
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ClaudeRetry.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ClaudeRetry.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ConnectorConvergence.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ConnectorConvergence.mutations"
bash "$SKILL_DIR/scripts/tlc-matrix.sh" "$PWD/tla/ReplayTransaction.matrix"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/tla/ReplayTransaction.mutations"
bash "$SKILL_DIR/scripts/setup.sh" lean "$PWD/lean"
bash "$SKILL_DIR/scripts/lean-check.sh" "$PWD/lean"
python3 "$SKILL_DIR/scripts/mutate.py" "$PWD/lean/Model/PolicyReplay.mutations"
npm run typecheck
npm test
```

Each command must exit zero. Matrix runs must report all runs and reach checks passed; mutations must report all detected with none uncovered; the Lean checker must print a proof PASS with no `sorry` and no added axiom. No CI job is added by these models.
