# Agent instructions

## Checks

- While you work, run `npm run typecheck` and `npm test`. `npm test` is code-only and starts no `java` or `lake` process.
- The formal models (`tla/`, `lean/`) are opt-in. Run `npm run verify:formal -- --changed` once, as the last step on a branch before the PR is marked ready. Never run it mid-branch.
- `verify:formal` needs the `agent-formal-verify` skill: set `SKILL_DIR` to its `formal-verify` directory. It runs each matrix's smoke section; `--full` runs the whole matrix and `--mutations` adds the mutation checks.
- After you fix a formal failure, run `npm test`, then rerun only the failing model: `npm run verify:formal -- <model>`.
- `npm run verify:formal` with no arguments lists the models.
