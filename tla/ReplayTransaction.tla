---- MODULE ReplayTransaction ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: how a diverged clone's own commits are moved onto the
   remote. The clone has local-only commits agentcfg wrote, the remote moved
   on, and the user (or an agent) keeps working in the clone while the sync
   runs. agentcfg builds the result in a scratch worktree, by rebase or by
   semantic replay, and lands it in the clone with `git reset --keep`. The
   question is whether any ordering of the sync's steps, the user's edits and
   commits, a failure or a crash can lose an uncommitted edit, move the branch
   off a commit the user made, or land a result that was never built.

   Sources followed (src/repo.ts):
     rebaseOwnCommits     the authorship check, then integrateOwnCommits
     integrateOwnCommits  reads the original HEAD and branch; planReplay; the
                          scratch build (rebase unless a commit carries a
                          follow move, then replay); the guard that HEAD and
                          the branch are unchanged; `reset --keep <built>`;
                          dropBackupTags
     planReplay           read-only: merge base, the both-sides agreement
                          check, op replay over git objects; null refuses
     withScratch          sweepScratch, `worktree add --detach`, the build,
                          then `worktree remove --force`, rmSync and a prune
                          fallback in the finally
     sweepScratch         removes a scratch worktree a killed sync left behind
     applyReplay          inside the scratch worktree only: `reset --hard`,
                          checkout and rm of the local commits' paths from git
                          objects, the policy text, commit
     pushWithRetry        a rejected push fetches and runs the same
                          integrateOwnCommits before pushing again

   The run, in order: Sweep, Plan, Add, Rebase (skipped when Moves), Replay
   (when the rebase failed or was skipped), Guard, Land, Cleanup. A refusal in
   Replay, Guard or Land still runs Cleanup. A crashed process skips Cleanup,
   so its scratch worktree stays registered until a later run's Sweep.

   Assumptions:
   - Every git command is atomic: a failure or a kill leaves the repository as
     it was before that command, and a kill lands between commands. In
     particular `reset --keep` either moves HEAD and rewrites only the files
     that differ between HEAD and the target, or refuses and changes nothing.
   - `reset --keep` refuses when a file that differs between HEAD and the
     target has an uncommitted change. An edit to any other file stays.
   - The user acts concurrently with every step: at most one uncommitted edit
     (to a file the result changes, or to one it does not) and at most one
     commit, each at any point of the run.
   - The guard and `reset --keep` are separate commands, so a user commit can
     land between them. `reset --keep` does not refuse that commit (it is not
     an uncommitted change), so the branch moves off it and only HEAD's reflog
     still names it. The model keeps that window and checks that it is the only
     way a user commit leaves the branch.
   Omitted:
   - Op computation and TOML text. planReplay and applyOp are opaque: a replay
     that refuses is the constant PlanRefuses, a replay commit that fails is
     ReplayFails. Lean's PolicyReplay covers the op algebra.
   - The push itself, and the remote moving again after the fetch.
   - The sync lock and a second agentcfg process; sweeping a live scratch
     worktree of another process is excluded by the age check and the lock.
*)
EXTENDS Naturals

\* Moves: a local commit carries a follow move, so the rebase is skipped
\* RebaseFails: the rebase in the scratch worktree conflicts
\* PlanRefuses: planReplay returns null (a both-sides conflict or a bad op)
\* ReplayFails: a git command inside applyReplay fails
\* AddFails: `worktree add` fails
\* EditOn: "none", or the file kind the user edits during the run:
\*         "remote" (a file the result changes) or "other"
\* UserCommits: the user commits in the clone at some point during the run
\* CrashAt: "none", or the step after which the process dies
\* Stray: a killed earlier run left its scratch worktree registered
CONSTANTS Moves, RebaseFails, PlanRefuses, ReplayFails, AddFails, EditOn, UserCommits, CrashAt, Stray

Steps == {"sweep", "plan", "add", "rebase", "replay", "guard", "land", "cleanup"}
Stages == Steps \cup {"landed", "refused", "crashed"}
Terminal == {"landed", "refused", "crashed"}

\* edit: "none", "kept" (the uncommitted edit is on disk) or "lost"
\* head: "orig", "user" (the user's commit) or "built" (the integrated result)
\* late: the user's commit landed inside the guard-to-land window
\* scratch: this run's worktree is registered; stray: an earlier run's is
\* outcome: what the run reports once Cleanup ran
\* over: the result landed while an edit to a file it changes was on disk
VARIABLES pc, built, head, edit, committed, late, scratch, stray, outcome, over
vars == <<pc, built, head, edit, committed, late, scratch, stray, outcome, over>>
user == <<edit, committed, late>>

Init ==
  /\ pc = "sweep" /\ built = FALSE /\ head = "orig"
  /\ edit = "none" /\ committed = FALSE /\ late = FALSE
  /\ scratch = FALSE /\ stray = Stray /\ outcome = "none" /\ over = FALSE

Go(s, next) == pc' = IF CrashAt = s THEN "crashed" ELSE next

\* ---- the user, at any point before the run ends ---------------------------
UserEdit ==
  /\ pc \notin Terminal /\ EditOn # "none" /\ edit = "none"
  /\ edit' = "kept"
  /\ UNCHANGED <<pc, built, head, committed, late, scratch, stray, outcome, over>>
UserCommit ==
  /\ pc \notin Terminal /\ UserCommits /\ ~committed
  /\ committed' = TRUE /\ head' = "user" /\ late' = (pc = "land")
  /\ UNCHANGED <<pc, built, edit, scratch, stray, outcome, over>>

\* ---- the run -------------------------------------------------------------
Sweep ==
  /\ pc = "sweep"
  /\ stray' = FALSE /\ Go("sweep", "plan")
  /\ UNCHANGED <<built, head, user, scratch, outcome, over>>
\* planReplay reads only git objects; its verdict is used if the rebase fails.
Plan ==
  /\ pc = "plan" /\ Go("plan", "add")
  /\ UNCHANGED <<built, head, user, scratch, stray, outcome, over>>
\* withScratch returns null before fn runs; the finally has nothing registered.
Add ==
  /\ pc = "add"
  /\ IF AddFails
     THEN /\ outcome' = "refused" /\ pc' = "refused" /\ UNCHANGED scratch
     ELSE /\ scratch' = TRUE /\ Go("add", IF Moves THEN "replay" ELSE "rebase") /\ UNCHANGED outcome
  /\ UNCHANGED <<built, head, user, stray, over>>
Rebase ==
  /\ pc = "rebase"
  /\ built' = ~RebaseFails
  /\ Go("rebase", IF RebaseFails THEN "replay" ELSE "guard")
  /\ UNCHANGED <<head, user, scratch, stray, outcome, over>>
Replay ==
  /\ pc = "replay"
  /\ IF PlanRefuses \/ ReplayFails
     THEN /\ outcome' = "refused" /\ Go("replay", "cleanup") /\ UNCHANGED built
     ELSE /\ built' = TRUE /\ Go("replay", "guard") /\ UNCHANGED outcome
  /\ UNCHANGED <<head, user, scratch, stray, over>>
\* integrateOwnCommits re-reads HEAD and the branch before it lands anything.
Guard ==
  /\ pc = "guard"
  /\ IF head # "orig"
     THEN /\ outcome' = "refused" /\ Go("guard", "cleanup")
     ELSE /\ Go("guard", "land") /\ UNCHANGED outcome
  /\ UNCHANGED <<built, head, user, scratch, stray, over>>
\* `reset --keep`: refuses on an uncommitted edit to a file the result changes.
\* A user commit made after the guard is not an uncommitted change, so the
\* reset moves the branch off it.
Land ==
  /\ pc = "land"
  /\ IF edit = "kept" /\ EditOn = "remote"
     THEN /\ outcome' = "refused" /\ UNCHANGED head
     ELSE /\ outcome' = "landed" /\ head' = "built"
  /\ over' = (head' = "built" /\ edit = "kept" /\ EditOn = "remote")
  /\ Go("land", "cleanup")
  /\ UNCHANGED <<built, user, scratch, stray>>
Cleanup ==
  /\ pc = "cleanup"
  /\ scratch' = FALSE /\ pc' = outcome
  /\ UNCHANGED <<built, head, user, stray, outcome, over>>

\* Stutter at a terminal state, so a stopped run is not reported as a deadlock.
Done == /\ pc \in Terminal /\ UNCHANGED vars

Next == Sweep \/ Plan \/ Add \/ Rebase \/ Replay \/ Guard \/ Land \/ Cleanup
        \/ UserEdit \/ UserCommit \/ Done

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Sweep) /\ WF_vars(Plan) /\ WF_vars(Add) /\ WF_vars(Rebase)
        /\ WF_vars(Replay) /\ WF_vars(Guard) /\ WF_vars(Land) /\ WF_vars(Cleanup)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages /\ built \in BOOLEAN /\ head \in {"orig", "user", "built"}
  /\ edit \in {"none", "kept", "lost"} /\ committed \in BOOLEAN /\ late \in BOOLEAN
  /\ scratch \in BOOLEAN /\ stray \in BOOLEAN
  /\ outcome \in {"none", "landed", "refused"} /\ over \in BOOLEAN
\* EditKept: no step ever discards the user's uncommitted edit.
EditKept == edit # "lost"
\* EditRefusesLanding: a result never lands over an edit to a file it changes.
EditRefusesLanding == ~over
\* UserCommitKept: the branch leaves a user commit only when that commit landed
\* inside the guard-to-land window; the guard catches every earlier one.
UserCommitKept == (committed /\ head # "user") => late
\* LandsBuilt: HEAD reaches the integrated result only once a build finished.
LandsBuilt == head = "built" => built
\* ScratchGone: a run that ended without crashing removed its scratch worktree,
\* and the sweep cleared any stray one before the run went on.
ScratchGone == (pc \in {"landed", "refused"} => ~scratch) /\ (pc \notin {"sweep", "crashed"} => ~stray)
\* Reported: a run that reports landed left the clone at the result, unless the
\* user committed on top of it afterwards.
Reported == pc = "landed" => (head = "built" \/ committed)

\* Every run ends: landed, refused or crashed.
Ends == <>(pc \in Terminal)
\* A run with a build and nothing in its way lands.
Clear == EditOn # "remote" /\ ~UserCommits /\ CrashAt = "none" /\ ~AddFails
Builds == (~Moves /\ ~RebaseFails) \/ ~(PlanRefuses \/ ReplayFails)
Lands == (Clear /\ Builds) => <>(pc = "landed")

\* ---- reach witnesses ------------------------------------------------------
\* An edit to a file the result does not change survives a landed result.
LandedWithEdit == pc = "landed" /\ edit = "kept"
\* A user commit made before the guard makes the run refuse.
CommitBeforeGuard == pc = "refused" /\ committed /\ ~late /\ built
\* The window the model keeps: a commit after the guard is left to the reflog.
CommitInWindow == pc = "landed" /\ committed /\ late
\* A crashed run leaves its scratch worktree for the next sweep.
StrayLeft == pc = "crashed" /\ scratch
====
