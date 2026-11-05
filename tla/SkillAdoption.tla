---- MODULE SkillAdoption ----
(* Copyright (c) 2026 Tyler Ho
   SPDX-License-Identifier: MIT

   What this models: one adoption of one candidate skill folder, as `adopt` runs it
   (src/intake.ts:278-367) over moveDir (245-263), copyVerified (220-243) and
   writeAtomic (260-272), then createDirLink's link back at the source path
   (src/render/links.ts:320-378) and the ownership write (src/intake.ts:353-366,
   src/state.ts:26-46). Two copies of the skill exist: the source folder
   (~/.claude/skills/<name>) and the library folder (<repo>/<name> or
   <repo>/installed/<author>/<name>). Each copy is complete, absent, or part-way
   through a copy or a recursive delete; a part-way copy holds neither. The run
   re-checks the source, refuses a name the library already has, moves the folder,
   writes the policy, links the source path back into the library and records that
   link in the ownership store. The questions are whether both copies can be lost or
   left incomplete, whether a library folder that was already there can be disturbed,
   and whether the ownership entry is claimed only for a link that exists and is never
   dropped without a row.

   Sources followed:
     src/intake.ts:50-56        isSkillDir: lstat(dir).isDirectory() and
                                lstat(dir/SKILL.md).isFile(); any throw is FALSE
     src/intake.ts:95-97        settled: the newest mtime under the folder is at
                                least SETTLE_MS (10 min) old
     src/intake.ts:101-118      userScopeTracked: a folder whose git toplevel is not
                                the policy repo and that git tracks reads "tracked"
     src/intake.ts:148-186      scanIntake's user-root loop: unsafe name (156-159),
                                unsettled (160), tracked (161-162, skipped with no
                                candidate and no row), library collision (170-176),
                                nested repo (177-180), then kind adopt (181)
     src/intake.ts:220-243      copyVerified: cp recursive with errorOnExist and
                                force:false into <to>.agentcfg-copy-<pid>.tmp, then a
                                name:size listing comparison against that copy, then
                                rename(tmp, to): the destination is only ever touched
                                by the rename, and a throw removes only the copy
     src/intake.ts:245-263      moveDir: mkdir(dirname(to)), rename (atomic), or on
                                EXDEV copyVerified(from, to) then remove(from), whose
                                failure is the "source_left" result
     src/intake.ts:265-277      writeAtomic: write a tmp file then rename it over the
                                policy, removing the tmp on a throw
     src/intake.ts:281-293      adopt's early refusals and the collision guard
                                library.has(name) || existsSync(dest)
     src/intake.ts:295-322      the give rule is built and parsed, the ownership state
                                is loaded, then the source is re-checked with
                                isSkillDir and settled and refused as adopt_changed
     src/intake.ts:324-329      a moveDir throw is refused as adopt_failed
     src/intake.ts:331-342      a writeAtomic throw rolls moveDir(dest, path) back,
                                and when that also fails the row names the destination
     src/intake.ts:344-352      the changed rows, and the source_left return that
                                skips the link entirely
     src/intake.ts:353-366      createDirLink, a stray_link row per leftover, a
                                link_back_failed row on failure, else
                                state.links[linkKey(path)] = dest then saveState
     src/render/links.ts:320-378  createDirLink: symlink then junction, mv of the tmp
                                name into place, bak restore, leftovers when an
                                unlink fails
     src/render/links.ts:398-425  applyLinks claims state.links only after a kind that
                                is not "failed"
     src/state.ts:26-46          saveState: storeBlock refuses a tracked store, then a
                                tmp write and rename
     src/fsedit.ts:127          storeBlock
     src/commands/skills.ts:105-119  `agentcfg adopt` repeats the tracked check and
                                passes settle:false
     src/commands/change.ts:102-104  mutate takes withLock, so that command is
                                serialized too
     src/sync.ts:274,412        sync holds withLock across the whole intake stage, and
                                every adopt call in one run shares one State object

   Variables:
     pc        the run's stage: scan, guard, recheck, move, sourceRemove (the tail of
               moveDir's EXDEV branch), policy, rollback, link, claim, then the
               terminal done, refused, skipped or crashed
     src       the source folder: complete, partial (a recursive delete stopped
               part-way), absent
     dest      the library folder: absent, complete, foreign (a folder that was
               already there), or partial - a state only a planted mutation reaches,
               since the copy publishes by an atomic rename and never leaves one
     probe     what isSkillDir + settled would answer now: ok, notdir, fresh
     foreign   history: a folder that stood at dest before this run moved anything
     policy    the policy file's text class: old (no give rule) or new
     linkAt    the source path after the move: none, ok (the link), failed
     moveOut   moveDir's result: none, moved, source_left
     changed   the run reports the adoption as changed (the two rows at 339-342)
     needs     the reason codes the run returns in needsYou
     store     the ownership entries on disk, as skill ids
     other     a second adoption of a different skill in the same run: idle or done

   Assumptions:
   - Content classes, not bytes. Every comparison in the code is a whole-folder test
     (isSkillDir, the name:size listing, the rename), so a folder is complete,
     partial or absent and nothing here counts files.
   - One run. sync holds withLock across the intake stage (src/sync.ts:274), and
     `agentcfg adopt` takes the same lock (src/commands/change.ts:102-104), so two runs
     never interleave. A run's steps are atomic and the process may die between any
     two of them (CrashAt).
   - The ownership store is a set of skill ids with an atomic read-modify-write, which
     is what the lock gives adopt's loadState (307) and saveState (355). Two adoptions
     in one sync run share one State object (src/sync.ts:412 passes the same `state`),
     so their claims add up. The destination each entry points at is not modelled
     because nothing in this run reads it back.
   - Trackedness is settled at scan time: scanIntake drops a tracked folder (162) and
     the `agentcfg adopt` CLI refuses one (111-119), while adopt's own re-check
     (311-317) asks only isSkillDir and settled, so a folder that becomes tracked
     inside the run is not modelled.
   - Races names the environment events a run may see: the source replaced by a
     symlink or losing SKILL.md (sourceSymlink), a fresh write under the source
     (sourceWrite), a library folder for the name appearing (destFolder). The first
     two can land only before the re-check, and the third only after the scan, which
     is the window the code checks in. No fairness is claimed on them.
   - Fail names the failures injected into one run, CrashAt the stages that crash.
     Both are finite, so a run always terminates; the model checks safety only, and
     every terminal state stutters rather than enabling another step.
   - `adopt_failed_at_dest` is a model token for the row at 334: the code returns
     reason_code adopt_failed there too, and the model separates it only because the
     action text names the destination folder.

   Not modelled:
   - a change to the source after the re-check (311-317) and before the rename: the
     rename moves whatever is at the path, symlink or not.
   - a rename onto an existing empty directory: POSIX rename replaces it, so only a
     non-empty destination folder is modelled as the ENOTEMPTY refusal.
   - a rename that fails with a non-EXDEV error is modelled only on the rename branch
     (Fail = {"rename"}); the EXDEV branch is the copy path.
   - createDirLink's bak/restore machinery: only made, failed and leftovers matter to
     the properties, so the symlink-then-junction attempts and the bak dance are one
     step.
   - the policy text itself: parse errors and a throwing addRule refuse before the
     move (290-302), so only the written/not-written class of the file is modelled.
   - linkKey's dirname realpath normalisation, so two source roots that differ only by
     a symlinked parent are distinct keys here.
   - a crash between createDirLink (348) and saveState (355) leaves a link nothing
     owns; the next scan skips the path because realSkillDirs' lstat sees a symlink,
     and render then reports a collision. The crash windows are reach witnesses here,
     not a recovery protocol.
   - install.ts's ensureBundledSkill and the `agentcfg adopt` caller, which pass
     settle:false and a different destination.
*)
EXTENDS Naturals, FiniteSets

\* CrossDevice: FALSE is the atomic rename, TRUE is moveDir's EXDEV copy path
\* Fail: the failures injected into this run
\* CrashAt: the stages at which the process may die
\* Races: the environment events this run may see
\* TrackedSource: the scanned folder is tracked by git, so scanIntake drops it
\* TwoSkills: a second adoption of a different skill shares the run and the store
CONSTANTS CrossDevice, Fail, CrashAt, Races, TrackedSource, TwoSkills

Skills == {"s1", "s2"}
Stages == {"scan", "guard", "recheck", "move", "sourceRemove", "policy",
           "rollback", "link", "claim", "done", "refused", "skipped", "crashed"}
Terminals == {"done", "refused", "skipped", "crashed"}
SrcStates == {"complete", "partial", "absent"}
DestStates == {"absent", "partial", "complete", "foreign"}
Probes == {"ok", "notdir", "fresh"}
LinkStates == {"none", "ok", "failed"}
Moves == {"none", "moved", "source_left"}
Texts == {"old", "new"}
FailTokens == {"rename", "copy", "cleanup", "sourceRemove", "policyWrite",
               "rollback", "link", "stray", "ownBlocked", "ownSave"}
RaceTokens == {"sourceSymlink", "sourceWrite", "destFolder"}
NeedsKinds == {"collision", "adopt_changed", "adopt_failed",
               "adopt_failed_at_dest", "source_cleanup_incomplete",
               "stray_link", "link_back_failed", "state_blocked",
               "state_save_failed"}
SaveKinds == {"state_blocked", "state_save_failed"}

VARIABLES pc, src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
          store, other

files == <<src, dest, policy, linkAt>>
owner == <<store, other>>
vars == <<pc, probe, moveOut, changed, needs, files, foreign, owner>>

Init ==
  /\ pc = "scan"
  /\ src = "complete"
  /\ dest = "absent"
  /\ probe = "ok"
  /\ foreign = FALSE
  /\ policy = "old"
  /\ linkAt = "none"
  /\ moveOut = "none"
  /\ changed = FALSE
  /\ needs = {}
  /\ store = {}
  /\ other = "idle"

\* ---- guards shared by several steps ---------------------------------------
\* the source path still holds a readable skill: the folder itself, or the link to
\* the library once the link back exists
HoldsSkill == src = "complete" \/ linkAt = "ok"
\* a run that returned to its caller, so its rows and its flags are final
Finished == pc \in {"done", "refused"}
\* the two rows a refused ownership save produces (state.ts:31, intake.ts:361-363)
SaveReported == needs \cap SaveKinds # {}

\* ---- one run --------------------------------------------------------------
\* scanIntake's user-root loop (148-186). A tracked folder is skipped outright: no
\* candidate, so no adopt and no row (161-162).
Scan ==
  /\ pc = "scan"
  /\ pc' = IF TrackedSource THEN "skipped" ELSE "guard"
  /\ UNCHANGED <<probe, moveOut, changed, needs, files, foreign, owner>>

\* the user replaces the source folder with a symlink, or drops its SKILL.md, after
\* the scan: isSkillDir (50-56) now reads FALSE.
SourceSymlinked ==
  /\ "sourceSymlink" \in Races
  /\ pc = "guard"
  /\ probe = "ok"
  /\ probe' = "notdir"
  /\ UNCHANGED <<pc, moveOut, changed, needs, files, foreign, owner>>

\* a fresh write under the source after the scan: settled (95-97) now reads FALSE.
SourceWritten ==
  /\ "sourceWrite" \in Races
  /\ pc = "guard"
  /\ probe = "ok"
  /\ probe' = "fresh"
  /\ UNCHANGED <<pc, moveOut, changed, needs, files, foreign, owner>>

\* a library folder for the name appears after the scan (another sync, a git pull, a
\* hand copy). Before the guard it is the collision at 285-288; after it, existsSync
\* is never asked again.
DestAppears ==
  /\ "destFolder" \in Races
  /\ pc \in {"guard", "recheck"}
  /\ dest = "absent"
  /\ dest' = "foreign"
  /\ foreign' = TRUE
  /\ UNCHANGED <<pc, probe, moveOut, changed, needs, src, policy, linkAt, owner>>

\* the collision guard at 285-288 refuses a destination that is already there.
Guard ==
  /\ pc = "guard"
  /\ dest = "foreign"
  /\ pc' = "refused"
  /\ needs' = needs \cup {"collision"}
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed,
                 owner>>

GuardClear ==
  /\ pc = "guard"
  /\ dest = "absent"
  /\ pc' = "recheck"
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, needs, owner>>

\* the re-check at 311-317: isSkillDir and settled both pass.
RecheckClear ==
  /\ pc = "recheck"
  /\ probe = "ok"
  /\ pc' = "move"
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, needs, owner>>

\* 312-317: either check failing is adopt_changed, and the folder is left alone.
RecheckChanged ==
  /\ pc = "recheck"
  /\ probe # "ok"
  /\ pc' = "refused"
  /\ needs' = needs \cup {"adopt_changed"}
  /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner>>

\* moveDir (240-258) on one filesystem: rename is atomic, so the source and the
\* destination swap in one step. Onto a folder that is already there the rename
\* fails with ENOTEMPTY and adopt refuses adopt_failed, leaving both alone
\* (319-324). A rename with any other error is the same refusal.
MoveRename ==
  /\ ~CrossDevice
  /\ pc = "move"
  /\ \/ /\ "rename" \in Fail
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner>>
     \/ /\ "rename" \notin Fail
        /\ dest = "foreign"
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<files, probe, foreign, moveOut, changed, owner>>
     \/ /\ "rename" \notin Fail
        /\ dest = "absent"
        /\ src' = "absent"
        /\ dest' = "complete"
        /\ moveOut' = "moved"
        /\ pc' = "policy"
        /\ UNCHANGED <<probe, foreign, policy, linkAt, changed, needs, owner>>

\* moveDir's EXDEV branch (250-262): copyVerified(from, to) copies into
\* <to>.agentcfg-copy-<pid>.tmp, compares the copy's listing with the source, and only
\* then renames the copy into place (220-243), after which the source removal runs. The
\* destination is therefore touched by that one atomic rename and nothing else: a folder
\* standing there when the rename runs makes it fail (ENOTEMPTY, or ENOTDIR for a file)
\* and is left as it is, a copy that fails or does not verify is removed under its own
\* temp name, and only an empty folder is replaced. Nothing removes a published folder.
MoveCopy ==
  /\ CrossDevice
  /\ pc = "move"
  /\ \/ /\ dest # "absent"
        \* the rename refuses a destination that is already there, whenever it appeared;
        \* the copy's own temp is removed and adopt refuses adopt_failed
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, owner>>
     \/ /\ dest = "absent"
        /\ "copy" \in Fail
        \* the copy stops part-way or does not verify: only the temp is removed and the
        \* destination was never created, so the source is untouched
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, owner>>
     \/ /\ dest = "absent"
        /\ "copy" \notin Fail
        \* the listing comparison passed and the rename publishes the whole skill in one
        \* step, with the source still there
        /\ dest' = "complete"
        /\ pc' = "sourceRemove"
        /\ UNCHANGED <<src, probe, foreign, policy, linkAt, moveOut, changed, needs,
                       owner>>

\* the tail of moveDir's EXDEV branch (251-256): the recursive delete of the source
\* can stop part-way, which moveDir reports as source_left.
SourceRemove ==
  /\ pc = "sourceRemove"
  /\ \/ /\ "sourceRemove" \in Fail
        /\ src' = "partial"
        /\ moveOut' = "source_left"
     \/ /\ "sourceRemove" \notin Fail
        /\ src' = "absent"
        /\ moveOut' = "moved"
  /\ pc' = "policy"
  /\ UNCHANGED <<dest, probe, foreign, policy, linkAt, changed, needs, owner>>

\* writeAtomic (265-277) over the policy file, then the changed rows (344-352). A
\* failed write leaves the old text; the caller rolls back from stage rollback.
WritePolicy ==
  /\ pc = "policy"
  /\ "policyWrite" \notin Fail
  /\ policy' = "new"
  /\ changed' = TRUE
  /\ \/ /\ moveOut = "source_left"
        \* 343-347: the source was only partly removed, so the run reports the
        \* cleanup and returns before any link is made
        /\ pc' = "done"
        /\ needs' = needs \cup {"source_cleanup_incomplete"}
     \/ /\ moveOut = "moved"
        /\ pc' = "link"
        /\ UNCHANGED needs
  /\ UNCHANGED <<src, dest, probe, foreign, linkAt, moveOut, owner>>

WritePolicyFails ==
  /\ pc = "policy"
  /\ "policyWrite" \in Fail
  /\ pc' = "rollback"
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
                 owner>>

\* 329-337. A source_left move is not rolled back at all (331); a destination that
\* will not move back is reported with the destination path in the row (334).
Rollback ==
  /\ pc = "rollback"
  /\ \/ /\ moveOut = "source_left"
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed_at_dest"}
        /\ UNCHANGED <<src, dest, moveOut, probe, foreign, policy, linkAt,
                       changed, owner>>
     \/ /\ moveOut = "moved"
        /\ "rollback" \in Fail
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed_at_dest"}
        /\ UNCHANGED <<src, dest, moveOut, probe, foreign, policy, linkAt,
                       changed, owner>>
     \/ /\ moveOut = "moved"
        /\ "rollback" \notin Fail
        /\ src' = "complete"
        /\ dest' = "absent"
        /\ pc' = "refused"
        /\ needs' = needs \cup {"adopt_failed"}
        /\ UNCHANGED <<moveOut, probe, foreign, policy, linkAt, changed, owner>>

\* createDirLink (src/render/links.ts:320-378) at the source path, then the rows it
\* produces (348-351). A failed link never reaches the ownership write.
LinkBack ==
  /\ pc = "link"
  /\ \/ /\ "link" \in Fail
        /\ linkAt' = "failed"
        /\ pc' = "done"
        /\ needs' = needs \cup {"link_back_failed"} \cup
                    (IF "stray" \in Fail THEN {"stray_link"} ELSE {})
        /\ UNCHANGED <<src, dest, probe, foreign, policy, moveOut, changed, store,
                       other>>
     \/ /\ "link" \notin Fail
        /\ linkAt' = "ok"
        /\ pc' = "claim"
        /\ needs' = needs \cup (IF "stray" \in Fail THEN {"stray_link"} ELSE {})
        /\ UNCHANGED <<src, dest, probe, foreign, policy, moveOut, changed, store,
                       other>>

\* state.links[linkKey(path)] = dest then saveState (353-366, src/state.ts:26-46).
\* storeBlock refuses a store git tracks; the write itself can throw.
Claim ==
  /\ pc = "claim"
  /\ \/ /\ "ownBlocked" \in Fail
        /\ pc' = "done"
        /\ needs' = needs \cup {"state_blocked"}
        /\ UNCHANGED <<store, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed>>
     \/ /\ "ownBlocked" \notin Fail
        /\ "ownSave" \in Fail
        /\ pc' = "done"
        /\ needs' = needs \cup {"state_save_failed"}
        /\ UNCHANGED <<store, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed>>
     \/ /\ "ownBlocked" \notin Fail
        /\ "ownSave" \notin Fail
        /\ store' = store \cup {"s1"}
        /\ pc' = "done"
        /\ UNCHANGED <<needs, other, src, dest, probe, foreign, policy, linkAt,
                       moveOut, changed>>

\* the process dies between two steps. A crash reports nothing, so pc is the only
\* trace of where the run stopped.
Crash ==
  /\ pc \in CrashAt
  /\ pc \notin Terminals
  /\ pc' = "crashed"
  /\ UNCHANGED <<src, dest, probe, foreign, policy, linkAt, moveOut, changed, needs,
                 owner>>

\* a second adoption of a different skill in the same run (src/sync.ts:412 shares one
\* State object): only its ownership write is modelled, because the store is all the
\* two share.
OtherClaim ==
  /\ TwoSkills
  /\ other = "idle"
  /\ other' = "done"
  /\ store' = store \cup {"s2"}
  /\ UNCHANGED <<pc, src, dest, probe, foreign, policy, linkAt, moveOut, changed,
                 needs>>

\* a run that has returned or died does nothing else
Stutter ==
  /\ pc \in Terminals
  /\ UNCHANGED vars

Next == Scan \/ SourceSymlinked \/ SourceWritten \/ DestAppears \/ Guard \/
        GuardClear \/ RecheckClear \/ RecheckChanged \/ MoveRename \/ MoveCopy \/
        SourceRemove \/ WritePolicy \/ WritePolicyFails \/ Rollback \/ LinkBack \/
        Claim \/ Crash \/ OtherClaim \/ Stutter

\* No fairness: every property below is a safety property, and a terminal state
\* stutters so TLC has no deadlock to report.
Spec == Init /\ [][Next]_vars

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ src \in SrcStates
  /\ dest \in DestStates
  /\ probe \in Probes
  /\ foreign \in BOOLEAN
  /\ policy \in Texts
  /\ linkAt \in LinkStates
  /\ moveOut \in Moves
  /\ changed \in BOOLEAN
  /\ needs \subseteq NeedsKinds
  /\ store \subseteq Skills
  /\ other \in {"idle", "done"}
  /\ CrossDevice \in BOOLEAN
  /\ Fail \subseteq FailTokens
  /\ CrashAt \subseteq Stages
  /\ Races \subseteq RaceTokens
  /\ TrackedSource \in BOOLEAN
  /\ TwoSkills \in BOOLEAN

\* 1. Given the source held the skill when the run started, at every step and after
\* every crash one of the two copies holds the whole skill. A part-way copy counts as
\* neither.
NoBothCopiesLost == HoldsSkill \/ dest = "complete"

\* 2. The source leaves the user root only after the destination holds a verified
\* copy: copyVerified's listing comparison (232-233) runs before remove(from) (252),
\* and the rename (246) moves the folder in one step.
CopyVerifiedBeforeSourceRemoval == src # "complete" => dest = "complete"

\* 3. A folder that already stood in the library is never overwritten or removed: the
\* guard refuses it (281-293), the move refuses a destination it did not make, and the
\* copy only ever publishes by renaming over a name nothing else holds (230-242).
DestinationNeverOverwritten == foreign = FALSE \/ dest = "foreign"

\* 4. A source folder git tracks never leaves the user root: scanIntake drops it
\* before adopt is called (161-162).
TrackedSourceNotMoved ==
  TrackedSource => /\ src = "complete"
                  /\ dest = "absent"
                  /\ changed = FALSE

\* 5. The ownership entry exists only when the link back does: the claim is the else
\* branch of the link-failure test (350-353), and nothing in the run removes a link.
OwnershipMatchesNative == "s1" \in store => linkAt = "ok"

\* 6. A failed policy write is not reported as a change, and either the skill is back
\* at the source or the row names the destination folder.
RollbackRestores ==
  (pc = "refused" /\ "policyWrite" \in Fail /\ moveOut # "none") =>
    /\ changed = FALSE
    /\ (src = "complete" /\ dest = "absent") \/
       ("adopt_failed_at_dest" \in needs)

\* 7. A run that reports the adoption as changed has the skill at the destination and
\* the policy text naming it; a refusal reports a row and changes nothing.
PolicyMatchesDisk ==
  /\ changed => /\ dest = "complete"
                /\ policy = "new"
  /\ pc = "refused" => /\ changed = FALSE
                       /\ needs # {}

\* 8. A successful link back either persists its ownership entry or reports a row; a
\* second adoption's entry is never dropped by this one.
OwnershipPersistsOrReports ==
  /\ (Finished /\ linkAt = "ok") => ("s1" \in store \/ SaveReported)
  /\ (TwoSkills /\ other = "done") => "s2" \in store

\* Reach predicates.
\* moveDir took the EXDEV branch and the copy verified: the source removal is next
CopyPathTaken == pc = "sourceRemove"
\* the copy verified and the recursive source removal stopped part-way
SourceLeftAfterVerifiedCopy == moveOut = "source_left" /\ dest = "complete"
\* the policy write failed and the run has not yet rolled the move back
RollbackWindow == pc = "rollback"
\* both symlink and junction failed, so the source path stayed empty
LinkBackFailed == linkAt = "failed"
\* a library folder appeared after the guard, so the guard could not report it
CollisionAfterGuard ==
  foreign /\ pc = "refused" /\ "collision" \notin needs
\* a tracked source is dropped by the scan: no candidate, no row
TrackedSourceSkipped == TrackedSource /\ pc = "skipped"
\* the crash point after the move and before the policy write
CrashedAfterMove == pc = "crashed" /\ moveOut = "moved"
\* the crash point after the link and before the ownership write
CrashedAfterLink == pc = "crashed" /\ linkAt = "ok"
\* the link exists and the ownership store refused to keep it
SaveRefusedAfterLink == linkAt = "ok" /\ SaveReported
\* two adoptions in one run, both entries on disk
BothEntriesStored == store = Skills
\* the run refused the copy and the folder that stood at the destination is untouched
ForeignFolderKept == pc = "refused" /\ foreign /\ dest = "foreign"
\* both copies hold the whole skill at once
BothCopiesComplete == src = "complete" /\ dest = "complete"
====
