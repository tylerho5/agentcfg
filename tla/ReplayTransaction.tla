---- MODULE ReplayTransaction ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: the transactional schedule of semantic replay. A clone has
   diverged, its local-only commits are (modelled as) agentcfg's own, and the
   remote moved on. Instead of parking the clone, agentcfg replays those
   commits' policy edits onto the remote's policy text inside a
   checkpoint-tag transaction and then pushes. The question is whether that
   transaction keeps the three assets it touches -- the branch, the recovery
   tag and the locally changed non-policy paths of the library -- consistent at
   every point where a git command can fail or the process can die.

   Sources followed (src/repo.ts):
     97          pull: a diverged clone enters replay through rebaseOwnCommits
     109-115     rebaseOwnCommits: authorship check, `rebase -q ref`, and on
                 failure `rebase --abort` then replayOwnCommits
     257-259     replayOwnCommits: merge-base of HEAD and ref, else refuse
     260-265     the both-sides agreement check: a path changed locally and
                 remotely with different content refuses the replay
     266-267     the commit list from ref..HEAD; empty refuses
     268-269     the remote policy text; a missing policy file refuses
     272-295     per-commit op replay: a parse error (278), opsBetween throwing
                 (282-286) or an op applying badly (287-294) returns false
                 before the clone is touched
     239-254,297-298  snapshot(local \ {agentcfg.toml}) into a temp dir; a
                 snapshot failure refuses before the clone is touched
     299-302     original HEAD, the `agentcfg-replay-backup-<hex>` tag name,
                 checkpoint = false, settled = false
     303-305     `git tag <backup> <original>`, then checkpoint = true
     306         `git reset --hard -q <ref>`
     307-314     per-path restore: rm the path, then copy it back unless the
                 snapshot lacked it (a local deletion stays deleted)
     315-316     write the replayed text, `git add -A`
     317-319     commit `agentcfg: sync: replay local commits onto the remote`
                 only when something is staged
     320-321     settled = true; return true
     322-324     catch: if checkpoint, settled = the rollback reset succeeded;
                 return false
     325-328     finally: remove the temp dir; delete the tag iff
                 checkpoint && settled
     388-397     pushWithRetry: push; a rejection with no agentcfg-authored
                 local commit set (394) stops without rebasing
     398-399     `pull --rebase --autostash`; on success push once more
     403-412     on a failed rebase: abort, resolve the upstream ref, replay
                 again on it (405), then push once more (406)
     413-415     the post-rebase push

   The transaction, in order: Check (the both-sides agreement), ComputeOps per
   local commit, Snapshot, Tag, Reset, Restore, WritePolicy, Commit, then Push.
   A throw anywhere in Tag..Commit reaches Rollback (the catch at 322-324) and
   the finally at 325-328. A crashed process runs neither, so the temp dir and
   the tag both survive (a crash between 306 and 327).

   Assumptions:
   - Every git command is atomic and synchronous: a failure or a kill leaves the
     repository as it was before that command, and a kill lands between
     commands, never inside one. `git tag`, `git reset --hard`, `git add`,
     `git commit` and `git push` succeed unless the run's constants say the step
     fails, so tagging and resetting need no separate permission to succeed.
   - No other process touches the clone: the sync lock (src/repo.ts:483-536
     withLock) is not modelled, so no second sync, no user edit and no garbage
     collection interleaves with the transaction. The tag is therefore never
     pruned by a concurrent collect, and the branch cannot move between 299 and
     306.
   - The push either succeeds or fails with a rejection on a non-fast-forward
     (331). Every other push failure (auth, offline, timeout) is outside the
     model: it returns without touching the branch.
   - The two commands below each run TLC in its own process: export a private
     `TMPDIR` first (`export TMPDIR=$(mktemp -d)`), because concurrent TLC JVMs
     sharing a temp dir can fail to extract their standard modules and abort a
     run with a spurious parse failure.
   - At most one injected failure and one injected crash per run, and an
     injected failure fires only in the first pass (Fails, below). The second
     pass, which only a failed `pull --rebase` reaches, therefore runs to
     completion; its own rollback and crash paths are the same actions with
     pass = 2 and are not re-exercised.
   - The clone starts diverged with 1-3 local-only commits, the remote already
     holds the policy file, and the merge base exists.
   - Ownership of the local-only commits is abstracted to the set Foreign: the
     commits whose subject does not start with `agentcfg: `. The model does not
     guard the FIRST pass on it (repo.ts:111 refuses such a clone on the pull
     path before any replay, and localCommitsAreOwn at 394 guards the retry).
     That is a deliberate over-approximation: a run with Foreign # {} still
     replays and pushes, so the retry-path guard is exercised instead of
     shadowed, and NoForeignRewrite then claims something about a clone the
     code would have refused earlier.

   Omitted:
   - TOML text form. The policy file is one abstract value: "local" (the local
     commit set's text), "remote" (the ref's text) and "replay" (the replayed
     text). Replay text is assumed distinct from the remote text, so a replay
     commit is always created; the "nothing staged" arm at 317 is not modelled.
   - Op computation correctness. opsBetween and applyOp are not modelled; a
     replay whose ops are wrong or incomplete still produces "replay". A
     refusal caused by a bad op or a parse error is modelled only as a step that
     stops the replay, not as which op was wrong.
   - Concurrency: two syncing clones, a concurrent commit on the remote, the
     lock, and the case where the remote advances between the fetch and the
     push beyond a single rejection.
   - All git plumbing detail: refs are "orig" (the original local HEAD),
     "remote" (the ref the replay resets to) and "replay" (the commit the replay
     creates). "replay" is by construction a child of "remote", because Commit
     runs only after Reset.

   Encoding: one program counter over the steps above, plus a `pass` counter
   for the replay reached from pushWithRetry (405). A crash is a step that
   applies its effect and stops with the process dead (pc = "crashed"): no
   catch, no finally, so the tag stays and the temp dir leaks. `hist`'s
   `failed` is set when a step threw (the catch at 322 ran or is due);
   `crashed` when the process died. Neither is ever cleared, so Recoverable and
   LibraryIntact speak about the whole run, not only the current pass.
*)
EXTENDS Naturals, FiniteSets

\* Commits: how many local-only commits the clone carries, 1-3
\* Foreign: commit indices whose subject does not start with `agentcfg: `
\* BadAt: 0, or the index of a commit whose replay ops fail to parse or apply
\* Differing: locally changed non-policy paths that also changed on the remote
\*            with different content, so Check refuses
\* FailAt: the rewrite step whose git command throws: "none", "tag", "reset",
\*         "restore", "write", "commit", or "push" for a rejected push
\* CrashAt: the rewrite step after which the process dies: "none", or one of the
\*          six above without "push"
\* RollbackFails: the rollback reset at 323 also fails
\* RebaseFails: the `pull --rebase` at 398 fails, so the second pass runs
\* LibPaths: the locally changed non-policy paths the snapshot covers
\* Deleted: the paths among LibPaths the local commits deleted
CONSTANTS Commits, Foreign, BadAt, Differing, FailAt, CrashAt, RollbackFails, RebaseFails, LibPaths, Deleted

FailPoints == {"none", "tag", "reset", "restore", "write", "commit", "push"}
CrashPoints == {"none", "tag", "reset", "restore", "write", "commit"}
Stages == {"start", "check", "compute", "snapshot", "tag", "reset", "restore",
           "write", "commit", "push", "retry", "repush", "rollback", "gaveup",
           "refuse", "done", "crashed"}
Terminal == {"gaveup", "refuse", "done", "crashed"}
LibContents == {"local", "remote", "gone"}
Texts == {"local", "remote", "replay"}
Refs == {"orig", "remote", "replay"}

VARIABLES pc, pass, applied, policy, lib, head, tag, checkpoint, settled, failed, crashed, temp, pushed

ctl == <<pc, pass, applied>>          \* where the replay is, and how far its op replay got
work == <<policy, lib, head>>         \* the clone: policy text, library paths, branch
chk == <<tag, checkpoint, settled>>   \* the checkpoint tag at 299-305,323-327
hist == <<failed, crashed, temp, pushed>>   \* what happened to the run
vars == <<ctl, work, chk, hist>>

\* A path at its local content: present as the local commits left it, which for
\* a deleted path (311, `if (!existsSync(from)) continue`) means absent.
LocalContent(p) == IF p \in Deleted THEN "gone" ELSE "local"
LocalLib == [p \in LibPaths |-> LocalContent(p)]
RemoteLib == [p \in LibPaths |-> "remote"]
Restored == \A p \in LibPaths : lib[p] = LocalContent(p)

\* A restore killed between the rm at 310 and the copy at 313: each path is still
\* at the remote's content, gone, or already back at its local content.
PartialRestore ==
  { f \in [LibPaths -> LibContents] :
      \A p \in LibPaths : f[p] \in {LocalContent(p), "remote", "gone"} }

\* The commit the current pass would roll back to: 299 `original` is HEAD when
\* the pass starts, so the second pass's checkpoint is the first pass's commit.
PassOrig == IF pass = 1 THEN "orig" ELSE "replay"

\* One injected failure and one injected crash per run. The failure fires in the
\* first pass only; the crash fires in whichever pass reaches that step (the
\* matrix's crash runs never reach the second pass).
Fails(s) == pass = 1 /\ FailAt = s
Crashes(s) == CrashAt = s
OwnCommits == Foreign = {}

Init ==
  /\ pc = "start" /\ pass = 1 /\ applied = 0
  /\ policy = "local" /\ lib = LocalLib /\ head = "orig"
  /\ tag = "none" /\ checkpoint = FALSE /\ settled = FALSE
  /\ failed = FALSE /\ crashed = FALSE /\ temp = FALSE /\ pushed = FALSE

Start == /\ pc = "start" /\ pc' = "check" /\ UNCHANGED <<pass, applied, work, chk, hist>>

\* The both-sides agreement check (260-265): a non-policy path changed on both
\* sides with different content refuses the replay.
Check == /\ pc = "check" /\ Differing = {} /\ pc' = "compute" /\ UNCHANGED <<pass, applied, work, chk, hist>>

\* 264 and 278/285/291/293 all return false before the clone is touched, and so
\* does the snapshot failure at 298. One refusal step covers them all.
Refuse ==
  /\ \/ /\ pc = "check" /\ Differing # {}
     \/ /\ pc = "compute" /\ applied < Commits /\ BadAt = applied + 1
  /\ pc' = "refuse"
  /\ UNCHANGED <<pass, applied, work, chk, hist>>

\* One local commit's ops applied to the in-memory text (273-295).
Compute ==
  /\ pc = "compute" /\ applied < Commits /\ BadAt # applied + 1
  /\ applied' = applied + 1 /\ pc' = "compute"
  /\ UNCHANGED <<pass, work, chk, hist>>

Computed == /\ pc = "compute" /\ applied = Commits /\ pc' = "snapshot" /\ UNCHANGED <<pass, applied, work, chk, hist>>

\* 297-298: the snapshot's temp dir exists from here until the finally at 326,
\* or for ever if the process dies.
Snapshot == /\ pc = "snapshot" /\ temp' = TRUE /\ pc' = "tag" /\ UNCHANGED <<pass, applied, work, chk, failed, crashed, pushed>>

\* 304: `git tag` throws, so checkpoint stays false, the catch at 322 skips the
\* rollback, and the finally at 327 has nothing to delete.
TagFails ==
  /\ pc = "tag" /\ Fails("tag")
  /\ failed' = TRUE /\ pc' = "gaveup"
  /\ UNCHANGED <<pass, applied, work, chk, crashed, temp, pushed>>

Tag ==
  /\ pc = "tag" /\ ~Fails("tag")
  /\ tag' = PassOrig /\ checkpoint' = TRUE
  /\ crashed' = Crashes("tag")
  /\ pc' = IF Crashes("tag") THEN "crashed" ELSE "reset"
  /\ UNCHANGED <<pass, applied, work, settled, failed, temp, pushed>>

\* 306: an atomic failure leaves the branch at the original HEAD, and the catch
\* at 323 then runs the rollback.
ResetFails ==
  /\ pc = "reset" /\ Fails("reset")
  /\ failed' = TRUE /\ pc' = "rollback"
  /\ UNCHANGED <<pass, applied, work, chk, crashed, temp, pushed>>

Reset ==
  /\ pc = "reset" /\ ~Fails("reset")
  /\ head' = "remote" /\ policy' = "remote" /\ lib' = RemoteLib
  /\ crashed' = Crashes("reset")
  /\ pc' = IF Crashes("reset") THEN "crashed" ELSE "restore"
  /\ UNCHANGED <<pass, applied, tag, checkpoint, settled, failed, temp, pushed>>

RestoreFails ==
  /\ pc = "restore" /\ Fails("restore")
  /\ failed' = TRUE /\ pc' = "rollback"
  /\ UNCHANGED <<pass, applied, work, chk, crashed, temp, pushed>>

\* 307-314: rm then copy, so a path the snapshot lacked is removed (absent).
Restore ==
  /\ pc = "restore" /\ ~Fails("restore")
  /\ \/ /\ Crashes("restore") /\ lib' \in PartialRestore /\ pc' = "crashed"
     \/ /\ ~Crashes("restore") /\ lib' = LocalLib /\ pc' = "write"
  /\ crashed' = Crashes("restore")
  /\ UNCHANGED <<pass, applied, policy, head, chk, failed, temp, pushed>>

WriteFails ==
  /\ pc = "write" /\ Fails("write")
  /\ failed' = TRUE /\ pc' = "rollback"
  /\ UNCHANGED <<pass, applied, work, chk, crashed, temp, pushed>>

Write ==
  /\ pc = "write" /\ ~Fails("write")
  /\ policy' = "replay"
  /\ crashed' = Crashes("write")
  /\ pc' = IF Crashes("write") THEN "crashed" ELSE "commit"
  /\ UNCHANGED <<pass, applied, lib, head, chk, failed, temp, pushed>>

CommitFails ==
  /\ pc = "commit" /\ Fails("commit")
  /\ failed' = TRUE /\ pc' = "rollback"
  /\ UNCHANGED <<pass, applied, work, chk, crashed, temp, pushed>>

\* 317-320 plus the finally at 326-327: the commit is created, settled becomes
\* true, the temp dir goes and the tag is deleted. A crash after the commit but
\* before the finally leaves both the tag and the temp dir behind.
Commit ==
  /\ pc = "commit" /\ ~Fails("commit")
  /\ head' = "replay"
  /\ crashed' = Crashes("commit")
  /\ IF Crashes("commit")
     THEN UNCHANGED <<tag, checkpoint, settled, temp>>
     ELSE /\ tag' = "none" /\ settled' = TRUE /\ temp' = FALSE /\ UNCHANGED checkpoint
  /\ pc' = IF Crashes("commit") THEN "crashed" ELSE "push"
  /\ UNCHANGED <<pass, applied, policy, lib, failed, pushed>>

\* 323 with a successful rollback: the branch is the pass's original HEAD again,
\* settled is true, and the finally deletes the tag.
RollbackOk ==
  /\ pc = "rollback" /\ ~RollbackFails
  /\ head' = PassOrig
  /\ policy' = IF pass = 1 THEN "local" ELSE "replay"
  /\ lib' = LocalLib
  /\ settled' = TRUE /\ tag' = "none" /\ temp' = FALSE
  /\ pc' = "gaveup"
  /\ UNCHANGED <<pass, applied, checkpoint, failed, crashed, pushed>>

\* 323 with a rollback that fails too: the clone keeps whatever the failed step
\* left, settled stays false, and the finally keeps the tag.
RollbackFail ==
  /\ pc = "rollback" /\ RollbackFails
  /\ temp' = FALSE
  /\ pc' = "gaveup"
  /\ UNCHANGED <<pass, applied, work, chk, failed, crashed, pushed>>

PushOk ==
  /\ pc = "push" /\ ~Fails("push")
  /\ pushed' = TRUE /\ pc' = "done"
  /\ UNCHANGED <<pass, applied, work, chk, failed, crashed, temp>>

\* 390-396: a rejected push rebases only when every local-only commit is
\* agentcfg's own; otherwise the push fails without a replay.
PushRejected ==
  /\ pc = "push" /\ Fails("push")
  /\ pc' = IF OwnCommits THEN "retry" ELSE "gaveup"
  /\ UNCHANGED <<pass, applied, work, chk, hist>>

\* 398: the rebase succeeded, so the replay commit sits on the new remote tip.
RetryOk ==
  /\ pc = "retry" /\ ~RebaseFails
  /\ head' = "replay" /\ pc' = "repush"
  /\ UNCHANGED <<pass, applied, policy, lib, chk, hist>>

\* 399-405: the rebase failed, `rebase --abort` returned the branch to the first
\* pass's commit, and replayOwnCommits runs again on the upstream ref.
RetryFails ==
  /\ pc = "retry" /\ RebaseFails
  /\ pass' = 2 /\ applied' = 0
  /\ settled' = FALSE /\ checkpoint' = FALSE /\ tag' = "none"
  /\ pc' = "check"
  /\ UNCHANGED <<work, hist>>

Repush ==
  /\ pc = "repush"
  /\ pushed' = TRUE /\ pc' = "done"
  /\ UNCHANGED <<pass, applied, work, chk, failed, crashed, temp>>

\* Stutter at a terminal state, so a stopped run is not reported as a deadlock.
Done == /\ pc \in Terminal /\ UNCHANGED vars

Next == Start \/ Check \/ Refuse \/ Compute \/ Computed \/ Snapshot
        \/ TagFails \/ Tag \/ ResetFails \/ Reset \/ RestoreFails \/ Restore
        \/ WriteFails \/ Write \/ CommitFails \/ Commit
        \/ RollbackOk \/ RollbackFail
        \/ PushOk \/ PushRejected \/ RetryOk \/ RetryFails \/ Repush \/ Done

\* Fairness: every step that can move the replay forward gets a turn. No step is
\* starved by a competing step (only one action is enabled at each pc), so weak
\* fairness per action is enough; Done is a terminal stutter and has none.
Spec == Init /\ [][Next]_vars
        /\ WF_vars(Start) /\ WF_vars(Check) /\ WF_vars(Refuse)
        /\ WF_vars(Compute) /\ WF_vars(Computed) /\ WF_vars(Snapshot)
        /\ WF_vars(TagFails) /\ WF_vars(Tag)
        /\ WF_vars(ResetFails) /\ WF_vars(Reset)
        /\ WF_vars(RestoreFails) /\ WF_vars(Restore)
        /\ WF_vars(WriteFails) /\ WF_vars(Write)
        /\ WF_vars(CommitFails) /\ WF_vars(Commit)
        /\ WF_vars(RollbackOk) /\ WF_vars(RollbackFail)
        /\ WF_vars(PushOk) /\ WF_vars(PushRejected)
        /\ WF_vars(RetryOk) /\ WF_vars(RetryFails) /\ WF_vars(Repush)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ pass \in {1, 2}
  /\ applied \in 0..Commits
  /\ policy \in Texts
  /\ lib \in [LibPaths -> LibContents]
  /\ head \in Refs
  /\ tag \in {"none"} \cup Refs
  /\ checkpoint \in BOOLEAN /\ settled \in BOOLEAN
  /\ failed \in BOOLEAN /\ crashed \in BOOLEAN
  /\ temp \in BOOLEAN /\ pushed \in BOOLEAN
  /\ FailAt \in FailPoints /\ CrashAt \in CrashPoints
  /\ Foreign \subseteq 1..Commits
  /\ BadAt \in 0..Commits
  /\ Deleted \subseteq LibPaths /\ Differing \subseteq LibPaths

\* Recoverable: after any failure or crash of a rewrite, the branch is the
\* pass's original HEAD again, or the recovery tag still names it (299-305,
\* 322-324, 327). A local commit is never unreachable without that tag.
Recoverable == (failed \/ crashed) => (head = PassOrig \/ tag = PassOrig)

\* LibraryIntact: every locally changed non-policy path is at its local content,
\* which for a deleted path means absent (307-314), unless the pass's checkpoint
\* tag still makes the original HEAD recoverable. A replay never leaves a path
\* at the remote's content when the local commits changed it.
LibraryIntact == \A p \in LibPaths : lib[p] = LocalContent(p) \/ tag = PassOrig

\* NoPartialPush: a push happens only once the policy file holds the replayed
\* text (315) and every snapshotted path is back (307-314).
NoPartialPush == pushed => (policy = "replay" /\ Restored)

\* NoForeignRewrite: the second pass -- the replay reached only from a failed
\* `pull --rebase` (405) -- never runs for a clone whose local-only commit
\* subjects are not all agentcfg's own (394).
NoForeignRewrite == pass = 2 => OwnCommits

\* TagLifecycle: the recovery tag exists exactly while a rewrite has begun and
\* has not settled. checkpoint is set only with the tag (304-305), and the
\* finally deletes the tag exactly when checkpoint && settled (327), so the tag
\* survives a failed rollback and a crash, and outlives neither a success nor a
\* successful rollback.
TagLifecycle == (tag # "none") = (checkpoint /\ ~settled)

\* ReplaySettles: with no injected failure and no injected crash the replay
\* pushes its commit. head = "replay" is by construction a child of "remote",
\* because Commit runs only after Reset.
ReplaySettles == <>(head = "replay" /\ pushed)

\* ---- reach predicates -----------------------------------------------------
\* A crash on the wrong side of the tag write: the tag is the only thing holding
\* the original HEAD.
TagHeld == crashed /\ tag # "none"
\* A restore killed mid-loop: at least one path is away from its local content
\* and the tag is the only thing holding it.
HalfRestored == crashed /\ ~Restored
\* The catch ran and its rollback succeeded: the tag has been deleted again.
RollbackSettled == pc = "gaveup" /\ settled
\* The second pass, which only a failed rebase reaches (399-405).
SecondPass == pass = 2
====
