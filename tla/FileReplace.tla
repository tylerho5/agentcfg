---- MODULE FileReplace ----
(* Copyright (c) 2026 Tyler Ho
   SPDX-License-Identifier: MIT

   What this models: one single-file replace transaction against one
   destination file, run by the one writer that holds the sync lock, against a
   concurrent external writer and an environment that may inject failures.
   editFile (src/fsedit.ts:167-205) is the modelled transaction. saveState
   (src/state.ts:26-46) and the sibling atomic writer writeAtomic
   (src/intake.ts:265-277) follow the same protocol - write a temp file beside
   the destination, then rename it over - minus the read, the transform and the
   re-read, because they publish a document built in memory.

   The questions:
     1. Can a reader of the destination ever see a partial write?
     2. Can a publish land content derived from a read that a concurrent write
        superseded (a lost update)?
     3. Does a tracked, or an unknown, guard verdict ever result in a write?
     4. Does a finished run ever leave its temp file behind?
     5. Does a replace happen when the transform asked for no change?
     6. Can a run loop forever instead of finishing or reporting a conflict?
     7. With an overlay (EditOptions.overlay, src/overlay.ts), is a tracked
        path ever replaced while its skip-worktree flag is not set, or deleted?

   Sources followed:
     src/fsedit.ts:26-35          anchorDir: the nearest ancestor that exists
     src/fsedit.ts:37-46          insideRepo: a path with no .git above it
                                  cannot be tracked, so a device store's guard
                                  costs no git process
     src/fsedit.ts:48-53          pathspec: relative to the anchor, or null on
                                  unrelated roots
     src/fsedit.ts:55-61          classify: exit 0 tracked, 1 untracked, a
                                  spawn error or anything else unknown
     src/fsedit.ts:63-76,78-88    resolveWritePath and resolveWritePathSync:
                                  the file's real target, else its real parent
                                  plus the name it will get, else the path
     src/fsedit.ts:90-99          statusOf: insideRepo, anchorDir, pathspec,
                                  then ls-files --error-unmatch
     src/fsedit.ts:101-108        statusOfSync: the same check through spawnSync
     src/fsedit.ts:110-117        trackedStatus and trackedStatusSync: resolve
                                  the write path first, then statusOf /
                                  statusOfSync. Every guard call resolves its
                                  argument, storeBlock's included, so a device
                                  store behind a symlinked folder is asked
                                  about where it physically lives
     src/fsedit.ts:127-132        storeBlock: tracked and unknown both block
     src/fsedit.ts:135-139        assertWritableStore: tracked throws
                                  TrackedPathError, unknown throws
                                  TrackedCheckError
     src/fsedit.ts:167-173        editFile: resolveWritePath (170), statusOf
                                  (171), then the refusal for tracked (172) and
                                  unknown (173), before any attempt runs
     src/fsedit.ts:175-178        the attempt loop: read the current content,
                                  transform it, and return false when the
                                  result is undefined or unchanged
     src/fsedit.ts:179-184        the null transform: the hook runs, the
                                  destination is re-read, then rm, with continue
                                  on a mismatch
     src/fsedit.ts:185-196        mkdir, the temp name <path>.agentcfg-<pid>,
                                  stat's mode, writeFile to the temp, chmod,
                                  beforeReplace, the re-read comparison, rename
     src/fsedit.ts:175,192-195,204
                                  a mismatch drops the temp and retries once;
                                  the second mismatch is EditConflictError
     src/fsedit.ts:188-201        the try/catch around every step that can throw
                                  after the temp exists: the catch removes the
                                  temp and rethrows (198-200)
     src/state.ts:26-46           saveState: storeBlock, mkdirSync, writeFileSync
                                  to <file>.<pid>.tmp, renameSync, and a catch
                                  that rmSyncs the temp before it rethrows
     src/intake.ts:265-277        writeAtomic: writeFile, rename, and an rm of
                                  the temp in the catch

   Content classes: the destination holds one of the complete versions in
   Versions, or Absent (ENOENT). The model never stores bytes, because every
   comparison the code makes is equality. Torn is the one value no step of this
   spec can produce: a mutation produces it to model an in-place write, which is
   the only way a reader could see a mix. Modes abstracts the permission bits
   stat reports and chmod restores (fsedit.ts:187,190): "private" for the
   formatted file the code is written to preserve, "public" for a file created
   with the default mode, NoMode for a destination stat could not read.

   Variables:
     pc         the run's phase: idle, guard, refused, read, transform,
                nochange, tmpwrite, chmod, hook, reread, cleanup, rename,
                published, delete-hook, delete-reread, deleted, failed,
                conflict, crashed
     attempt    the attempt loop's index: 0 for the first attempt, 1 for the
                retry, at most 2 (fsedit.ts:175)
     dest       the destination's content
     dMode      the destination's mode
     tmp        the temp file's content, Absent when there is no temp file
     tMode      the temp file's mode
     read       the content this attempt read (fsedit.ts:176)
     wanted     what the transform produced: a version, Absent for the null
                transform that deletes, or Undefined for an undefined result
                that keeps the file (fsedit.ts:177)
     mode       the destination's mode as captured before the temp write, or
                NoMode when stat failed (fsedit.ts:187)
     confirmed  whether the re-read found the content this attempt read
                (fsedit.ts:192)
     verdict    the guard's answer: tracked, untracked, unknown, or GuardNotRun
                before the guard has run
     wrote      ghost: this run has replaced or removed the destination
     same       ghost: the transform asked for the content the file already
                holds, or for nothing at all (fsedit.ts:178)
     failedAt   ghost: the site that threw, for the failure witnesses
     lost       ghost: some run published from a read a concurrent write had
                superseded; monotone for the whole execution
     failHistory ghost: an earlier run ended at failed
     advAt      ghost: the window the concurrent writer last wrote in
     advWrites  how many concurrent writes remain
     crashes    how many crashes remain

   Assumptions:
   - One writer, holding the lock. editFile, saveState and writeAtomic are all
     called under it, so no step of one run interleaves with another run's. The
     lock is not a variable here; a second writer would be a second run, which
     is what Return models.
   - The destination's content is one atom, and the concurrent writer replaces
     it with a complete version. A user editing config.toml in an editor, a
     script rewriting it, or a later agentcfg run with its own pid writes a
     whole file, not a prefix.
   - Shape selects the writer under test: "edit" is editFile, "store" is
     saveState and writeAtomic. GuardVerdict is the answer the guard gets for
     the whole instance: whether the checkout tracks the path is a property of
     the repository, and the model does not let it change inside a run. The git
     index changing between the guard check (fsedit.ts:171) and the publish
     (196) is an assumption, not a promise: the code re-checks nothing, so a
     path that becomes tracked in that window is written.
   - Fails selects the sites that may throw: the temp write (189), chmod (190),
     the beforeReplace hook (191, and 180 for the null transform), the re-read
     (192) and the rename (196). A site in Fails may still succeed on a given
     attempt, so a run can fail once, be called again, and publish; a site not
     in Fails never fails. resolveWritePath (63-88), mkdir (185) and stat (187)
     do not fail: stat's failure is modelled as NoMode, which is what the code
     treats it as.
   - A failure is terminal for the run: editFile throws and saveState returns a
     block, so nothing else in that run writes. The caller's next call is a new
     run, with its own guard, its own attempt counter and its own temp name.
   - The failure path removes the temp file, and that is the shipped
     behaviour: every step that can throw after the temp exists runs inside the
     try at fsedit.ts:188, whose catch removes the temp before rethrowing
     (198-200), and saveState does the same in its nested try (state.ts:36-43).
     writeAtomic's catch removes it too (intake.ts:270-272). The three mutations
     that leave <path>.agentcfg-<pid> or <file>.<pid>.tmp behind are planted
     regressions of that cleanup, which NoStrayTempOnFinish must catch. A kill
     is still exempt: nothing sweeps what a dead process left, because the temp
     name carries that process's pid (fsedit.ts:186, state.ts:32) and no code
     path looks for a temp it did not create.
   - Crash is an environment event bounded by CrashBudget and needs
     pc \notin Finished. It is the one way a run stops without finishing, so
     NoStrayTempOnFinish exempts it, and the liveness runs take CrashBudget = 0.
   - AdvWrites bounds the concurrent writer's writes per instance, so the model
     is finite; a writer that never stops is covered by AdvWrites >= 2, because
     the run spends at most two attempts and then reports a conflict.
   - Fairness: weak fairness on every writer step (Start, CheckGuard, Read,
     Transform, TmpWrite, StoreTmpWrite, Chmod, Hook, Reread, Cleanup, Rename,
     DeleteHook, DeleteReread, Return). AdvWrite and Crash get none.

   Not modelled:
   - A concurrent write in the window between the re-read (fsedit.ts:192) and
     the rename (196): AdvWrite is disabled while pc = "rename". rename(2) has
     no compare-and-swap, so a write that lands there is still lost. That is the
     protocol's residual gap, and this model states it rather than claiming
     it away.
   - A failure of the first read (fsedit.ts:176) other than ENOENT. It throws
     before a temp file exists, which is the same terminal as a refused guard
     with nothing written, so it adds no state.
   - resolveWritePath (fsedit.ts:63-88), mkdir (185) and the temp name's pid:
     paths, symlink resolution, directory creation and a second process's pid
     are not state here. A symlinked destination, a temp on a different
     filesystem (rename would be a copy) and a read-only directory are outside
     the model.
   - Encodings (opts.encoding, the UTF-16LE BOM for task XML) and the file's
     bytes: content is an atom from Versions and every comparison is equality.
   - The guard resolves its argument before it asks anything: trackedStatus and
     trackedStatusSync hand resolveWritePath's / resolveWritePathSync's result
     to statusOf / statusOfSync (fsedit.ts:110-117), so the path insideRepo
     walks is the physical location, and a device store behind a symlinked
     folder is asked about the repo above where it really lives. A missing
     binary, a 10s timeout, exit 128 with "not a git repository", a permission
     error and a pathspec on another root all collapse into the untracked and
     unknown verdicts (fsedit.ts:55-61, 91, 94, 102, 105). A device store file
     such as owned.json is a destination with no .git above its resolved path,
     which insideRepo (37-46) answers untracked without spawning git.
   - Durability: no disk cache, no fsync, no crash recovery of the directory
     entry, so a crash never leaves a torn destination and the temp file a crash
     leaves behind is the only crash residue the model can see.
   - saveState's document: one version of state.json's content stands for the
     whole JSON. loadState's merge of a partial document is not modelled, and
     neither are moveDir (intake.ts:245-263) and copyVerified (220-243), which
     are a different protocol.
*)
EXTENDS Naturals

\* Versions: the complete contents the caller or the store may hold
\* ContentAtStart: the destination's content before the first run
\* ModeAtStart: the destination's mode before the first run
\* Shape: "edit" for editFile, "store" for saveState and writeAtomic
\* GuardVerdict: the answer the guard gets: tracked, untracked or unknown
\* AdvWrites: how many times the concurrent writer may rewrite the destination
\* Fails: the failure sites that may throw
\* CrashBudget: how many times a process may be killed
\* Overlay: the caller passed EditOptions.overlay, which lets a tracked path
\* through and sets its skip-worktree flag before the rename
CONSTANTS Versions, ContentAtStart, ModeAtStart, Shape, GuardVerdict, AdvWrites,
          Fails, CrashBudget, Overlay

Absent == "absent"
Undefined == "undefined"
Torn == "torn"
NoMode == "nomode"
DefaultMode == "public"
PrivateMode == "private"
GuardNotRun == "notrun"
NoSite == "nose"

Modes == {PrivateMode, DefaultMode}
Contents == Versions \cup {Absent}
Results == Contents \cup {Undefined}
Destinations == Contents \cup {Torn}
Verdicts == {"tracked", "untracked", "unknown"}
Sites == {"tmpwrite", "chmod", "hook", "reread", "flag", "rename"}
Windows == {"before", "during", "after"}
Phases == {"idle", "guard", "refused", "read", "transform", "nochange",
           "tmpwrite", "chmod", "hook", "reread", "cleanup", "rename",
           "published", "delete-hook", "delete-reread", "deleted", "failed",
           "conflict", "crashed"}
\* A run that has stopped and reported: published, no change, refused,
\* deleted, a thrown failure or a conflict
\* (fsedit.ts:172-173,178,183,200,202,204).
Finished == {"published", "nochange", "refused", "deleted", "failed",
             "conflict"}
\* The window the re-read closes: after the attempt read the destination and
\* before it re-reads it (fsedit.ts:176 to 192).
ReadWindow == {"transform", "tmpwrite", "chmod", "hook", "delete-hook"}

VARIABLES pc, attempt, dest, dMode, tmp, tMode, read, wanted, mode, confirmed,
          verdict, wrote, same, failedAt, lost, failHistory, advAt, advWrites,
          crashes, flag

file == <<dest, dMode, tmp, tMode>>
locals == <<read, wanted, mode, confirmed>>
marks == <<lost, failHistory, advAt>>
adv == <<advWrites, crashes>>
vars == <<pc, attempt, file, locals, verdict, wrote, same, failedAt, marks, adv,
          flag>>

Init ==
  /\ pc = "idle"
  /\ attempt = 0
  /\ dest = ContentAtStart
  /\ dMode = ModeAtStart
  /\ tmp = Absent
  /\ tMode = DefaultMode
  /\ read = Absent
  /\ wanted = Undefined
  /\ mode = NoMode
  /\ confirmed = FALSE
  /\ verdict = GuardNotRun
  /\ wrote = FALSE
  /\ same = FALSE
  /\ failedAt = NoSite
  /\ lost = FALSE
  /\ failHistory = FALSE
  /\ advAt = "none"
  /\ advWrites = AdvWrites
  /\ crashes = CrashBudget
  /\ flag = FALSE

\* ---- guards shared by several steps ---------------------------------------
\* fsedit.ts:178: undefined keeps the file, and so does the content it already
\* has. A null result (Absent) keeps it only when there is no file to delete.
KeepsFile(w) == w = Undefined \/ w = read
\* The phase a cleared guard enters. A replace reads the file first; a document
\* writer has nothing to read and nothing to re-read (state.ts:33-35,
\* intake.ts:266-268).
AfterGuard == IF Shape = "store" THEN "tmpwrite" ELSE "read"
\* fsedit.ts:175,192-195,204: a mismatched attempt retries while one attempt
\* remains.
RetryAgain == attempt = 0
\* fsedit.ts:192-195: the destination still holds the content this attempt read.
Confirmed == dest = read
\* The window the concurrent write landed in, for the witness AdvAt.
Window ==
  IF pc \in {"idle", "guard", "read"} THEN "before"
  ELSE IF pc \in ReadWindow THEN "during"
  ELSE "after"

\* ---- one run --------------------------------------------------------------
\* The caller's call: resolveWritePath (fsedit.ts:170) or state.file
\* (state.ts:28) resolves the path, which the model does not track. The run's
\* ghosts reset; lost does not, because it is a claim about the whole execution.
Start ==
  /\ pc = "idle"
  /\ pc' = "guard"
  /\ attempt' = 0
  /\ confirmed' = FALSE
  /\ wrote' = FALSE
  /\ same' = FALSE
  /\ failedAt' = NoSite
  /\ UNCHANGED <<file, read, wanted, mode, verdict, lost, failHistory, advAt,
                 adv, flag>>

\* statusOf (fsedit.ts:171) or storeBlock (state.ts:28). A tracked or unknown
\* verdict refuses the write before any attempt runs: the throw at
\* fsedit.ts:172-173, assertWritableStore at 135-139, or the block saveState
\* returns at state.ts:29.
\* With an overlay, editFile lets a tracked edit through (src/overlay.ts).
Passes(v) == v = "untracked" \/ (v = "tracked" /\ Overlay /\ Shape = "edit")

CheckGuard ==
  /\ pc = "guard"
  /\ verdict' = GuardVerdict
  /\ pc' = IF Passes(GuardVerdict) THEN AfterGuard ELSE "refused"
  /\ UNCHANGED <<file, locals, attempt, wrote, same, failedAt, marks, adv, flag>>

\* readOrNull (fsedit.ts:176) or, for the record, loadState's read
\* (state.ts:16-24). The attempt's snapshot is the destination's content.
Read ==
  /\ pc = "read"
  /\ read' = dest
  /\ pc' = "transform"
  /\ UNCHANGED <<file, wanted, mode, confirmed, verdict, attempt, wrote, same,
                 failedAt, marks, adv, flag>>

\* The caller's transform (fsedit.ts:177-178), which the environment supplies:
\* undefined keeps the file, so does the content it already holds, null deletes
\* it, and anything else replaces it.
Transform ==
  /\ pc = "transform"
  /\ \E w \in Results :
       /\ wanted' = w
       /\ same' = KeepsFile(w)
       /\ pc' = IF KeepsFile(w) THEN "nochange"
                ELSE IF w = Absent THEN "delete-hook"
                ELSE "tmpwrite"
  /\ UNCHANGED <<file, read, mode, confirmed, verdict, attempt, wrote, failedAt,
                 marks, adv, flag>>

\* The replacement goes to a sibling temp file, never to the destination
\* (fsedit.ts:185-189). mode captures the destination's mode before the temp
\* exists (187), which is why a failed stat leaves NoMode and the chmod is
\* skipped. The failure branch is the shipped catch's cleanup of the temp file
\* (198-200).
TmpWrite ==
  /\ pc = "tmpwrite"
  /\ Shape = "edit"
  /\ mode' = IF dest = Absent THEN NoMode ELSE dMode
  /\ tMode' = DefaultMode
  /\ \/ /\ pc' = "chmod"
        /\ tmp' = wanted
        /\ failedAt' = failedAt
     \/ /\ "tmpwrite" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "tmpwrite"
  /\ UNCHANGED <<dest, dMode, read, wanted, confirmed, verdict, attempt, wrote,
                 same, marks, adv, flag>>

\* saveState (state.ts:33-35) and writeAtomic (intake.ts:266-268) publish a
\* document built in memory. Neither reads the destination and neither re-reads
\* it, so confirmed is true by construction: NoLostUpdate is a claim about the
\* replace transaction, and a concurrent write to a device store is clobbered by
\* design. Both remove their temp in the catch (state.ts:36-43,
\* intake.ts:270-272).
StoreTmpWrite ==
  /\ pc = "tmpwrite"
  /\ Shape = "store"
  /\ tMode' = DefaultMode
  /\ \/ /\ pc' = "rename"
        /\ tmp' \in Versions
        /\ confirmed' = TRUE
        /\ failedAt' = failedAt
     \/ /\ "tmpwrite" \in Fails
        /\ pc' = "failed"
        /\ confirmed' = TRUE
        /\ tmp' = Absent
        /\ failedAt' = "tmpwrite"
  /\ UNCHANGED <<dest, dMode, read, wanted, mode, attempt, verdict, wrote, same,
                 marks, adv, flag>>

\* chmod(tmp, mode & 0o7777) (fsedit.ts:190) keeps the destination's mode
\* on the replacement. NoMode means stat failed and the call is skipped.
Chmod ==
  /\ pc = "chmod"
  /\ \/ /\ pc' = "hook"
        /\ tMode' = IF mode = NoMode THEN tMode ELSE mode
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "chmod" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ tMode' = tMode
        /\ failedAt' = "chmod"
  /\ UNCHANGED <<dest, dMode, read, wanted, mode, confirmed, verdict, attempt,
                 wrote, same, marks, adv, flag>>

\* beforeReplace (fsedit.ts:191), a caller hook that may throw after the temp
\* file exists and before the destination is re-read.
Hook ==
  /\ pc = "hook"
  /\ \/ /\ pc' = "reread"
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "hook" \in Fails
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "hook"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 attempt, wrote, same, marks, adv, flag>>

\* The re-read (fsedit.ts:192-195). confirmed records whether the destination
\* still holds the content this attempt read; a mismatch abandons the attempt
\* (192-195) instead of publishing, which is what NoLostUpdate buys.
Reread ==
  /\ pc = "reread"
  /\ \/ /\ confirmed' = Confirmed
        /\ pc' = IF Confirmed THEN "rename" ELSE "cleanup"
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "reread" \in Fails
        /\ confirmed' = Confirmed
        /\ pc' = "failed"
        /\ tmp' = Absent
        /\ failedAt' = "reread"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, verdict, attempt, wrote,
                 same, marks, adv, flag>>

\* The overlay step (src/overlay.ts overlayWriter): record the bytes, then
\* git update-index --skip-worktree. A held index.lock fails it, and editFile
\* removes the temp file and writes nothing.
\* It runs at the rename phase, before Rename may fire.
SetFlag ==
  /\ pc = "rename"
  /\ verdict = "tracked"
  /\ ~flag
  /\ \/ /\ pc' = "rename"
        /\ flag' = TRUE
        /\ tmp' = tmp
        /\ failedAt' = failedAt
     \/ /\ "flag" \in Fails
        /\ pc' = "failed"
        /\ flag' = flag
        /\ tmp' = Absent
        /\ failedAt' = "flag"
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 attempt, wrote, same, marks, adv>>

\* fsedit.ts:192-195 with 175 and 204: the abandoned attempt drops its temp file
\* and the loop reads again while an attempt remains. The second mismatch is
\* EditConflictError.
Cleanup ==
  /\ pc = "cleanup"
  /\ attempt' = IF RetryAgain THEN 1 ELSE attempt
  /\ pc' = IF RetryAgain THEN "read" ELSE "conflict"
  /\ tmp' = Absent
  /\ UNCHANGED <<dest, dMode, tMode, read, wanted, mode, confirmed, verdict,
                 wrote, same, failedAt, marks, adv, flag>>

\* rename(tmp, path) (fsedit.ts:196): the destination becomes the temp file's
\* content and mode in one step, which is what keeps it atomic. lost records a
\* publish that the re-read did not confirm; only a mutation reaches it. The
\* failure branch is the shipped catch's cleanup of the temp file (198-200).
\* A tracked destination is renamed over only once its flag is set.
FlagReady == verdict # "tracked" \/ flag

Rename ==
  /\ pc = "rename"
  /\ FlagReady
  /\ \/ /\ pc' = "published"
        /\ dest' = tmp
        /\ dMode' = tMode
        /\ tmp' = Absent
        /\ wrote' = TRUE
        /\ lost' = (lost \/ ~confirmed)
        /\ failedAt' = failedAt
     \/ /\ "rename" \in Fails
        /\ pc' = "failed"
        /\ dest' = dest
        /\ dMode' = dMode
        /\ tmp' = Absent
        /\ wrote' = wrote
        /\ lost' = lost
        /\ failedAt' = "rename"
  /\ UNCHANGED <<tMode, read, wanted, mode, confirmed, verdict, attempt, same,
                 failHistory, advAt, adv, flag>>

\* fsedit.ts:180-181: the null transform's hook, before the destination is
\* re-read. No temp file exists on this branch, so a throw leaves none.
DeleteHook ==
  /\ pc = "delete-hook"
  /\ \/ /\ pc' = IF verdict = "tracked" THEN "failed" ELSE "delete-reread"
        /\ failedAt' = failedAt
     \/ /\ "hook" \in Fails
        /\ pc' = "failed"
        /\ failedAt' = "hook"
  /\ UNCHANGED <<file, locals, verdict, attempt, wrote, same, marks, adv, flag>>

\* fsedit.ts:181-182: the re-read and the rm. Deleting publishes no content, so
\* a mismatch only costs a retry; the rm is the run's only change to the
\* destination on this branch. The re-read and the rm are one step here, so the
\* window between them is the same one the model does not cover.
DeleteReread ==
  /\ pc = "delete-reread"
  /\ \/ /\ Confirmed
        /\ dest' = Absent
        /\ wrote' = TRUE
        /\ attempt' = attempt
        /\ pc' = "deleted"
        /\ failedAt' = failedAt
     \/ /\ ~Confirmed
        /\ dest' = dest
        /\ wrote' = wrote
        /\ attempt' = IF RetryAgain THEN 1 ELSE attempt
        /\ pc' = IF RetryAgain THEN "read" ELSE "conflict"
        /\ failedAt' = failedAt
     \/ /\ "reread" \in Fails
        /\ dest' = dest
        /\ wrote' = wrote
        /\ attempt' = attempt
        /\ pc' = "failed"
        /\ failedAt' = "reread"
  /\ UNCHANGED <<dMode, tmp, tMode, read, wanted, mode, confirmed, verdict, same,
                 marks, adv, flag>>

\* editFile returns (fsedit.ts:178,183,202,204) or saveState returns its block
\* (state.ts:29); the caller may call again. failHistory is what the witness
\* RecoveredAfterFailure reads.
Return ==
  /\ pc \in Finished
  /\ pc' = "idle"
  /\ failHistory' = (failHistory \/ pc = "failed")
  /\ UNCHANGED <<file, locals, verdict, attempt, wrote, same, failedAt, lost,
                 advAt, adv, flag>>

\* ---- between the writer's steps -------------------------------------------
\* The concurrent external writer: the user in an editor, another process, or a
\* later agentcfg run with its own pid. It writes a complete version, never a
\* mix, and it may write between any two writer steps except between the re-read
\* and the rename (see Not modelled). It does not touch the snapshot the writer
\* read, so Confirmed falls when it lands inside the read window.
AdvWrite ==
  /\ advWrites > 0
  /\ pc # "rename"
  /\ advWrites' = advWrites - 1
  /\ dest' \in Contents \ {dest}
  /\ advAt' = Window
  /\ UNCHANGED <<pc, attempt, dMode, tmp, tMode, read, wanted, mode, confirmed,
                 verdict, wrote, same, failedAt, lost, failHistory, crashes, flag>>

\* A killed process. Whatever temp file it had stays on disk under this run's
\* pid, for nobody to remove, which is why NoStrayTempOnFinish exempts it and
\* why the liveness runs take CrashBudget = 0.
Crash ==
  /\ crashes > 0
  /\ pc \notin Finished
  /\ pc # "crashed"
  /\ crashes' = crashes - 1
  /\ pc' = "crashed"
  /\ UNCHANGED <<attempt, file, locals, verdict, wrote, same, failedAt, lost,
                 failHistory, advAt, advWrites, flag>>

\* The process is gone, so nothing in the run advances again and whatever the
\* run left on disk, including a temp file, stays there. This is the state
\* NoStrayTempOnFinish exempts.
Crashed ==
  /\ pc = "crashed"
  /\ UNCHANGED vars

Next == Start \/ CheckGuard \/ Read \/ Transform \/ TmpWrite \/ StoreTmpWrite \/
        Chmod \/ Hook \/ Reread \/ SetFlag \/ Cleanup \/ Rename \/ DeleteHook \/
        DeleteReread \/ Return \/ AdvWrite \/ Crash \/ Crashed

\* Weak fairness on every writer step. The concurrent writer and the crash get
\* none: the environment may rewrite the file or kill the process at any point.
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(CheckGuard) /\
        WF_vars(Read) /\ WF_vars(Transform) /\ WF_vars(TmpWrite) /\
        WF_vars(StoreTmpWrite) /\ WF_vars(Chmod) /\ WF_vars(Hook) /\
        WF_vars(Reread) /\ WF_vars(SetFlag) /\ WF_vars(Cleanup) /\ WF_vars(Rename) /\
        WF_vars(DeleteHook) /\ WF_vars(DeleteReread) /\ WF_vars(Return)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Phases
  /\ attempt \in 0..1
  /\ dest \in Destinations
  /\ dMode \in Modes
  /\ tmp \in Contents
  /\ tMode \in Modes
  /\ read \in Contents
  /\ wanted \in Results
  /\ mode \in Modes \cup {NoMode}
  /\ confirmed \in BOOLEAN
  /\ verdict \in Verdicts \cup {GuardNotRun}
  /\ wrote \in BOOLEAN
  /\ same \in BOOLEAN
  /\ failedAt \in Sites \cup {NoSite}
  /\ lost \in BOOLEAN
  /\ failHistory \in BOOLEAN
  /\ advAt \in Windows \cup {"none"}
  /\ advWrites \in 0..AdvWrites
  /\ crashes \in 0..CrashBudget
  /\ flag \in BOOLEAN

\* 1. AtomicContent: the destination always holds one of the complete versions
\* or is absent. A reader never sees a mix, because the replacement is written
\* to the temp file and the destination is replaced by rename
\* (fsedit.ts:185-196, state.ts:33-35, intake.ts:266-268).
AtomicContent == dest \in Contents

\* 2. NoLostUpdate: no publish landed content derived from a read a concurrent
\* write had superseded. The re-read (fsedit.ts:192-195) compares what it finds
\* with the content this attempt read, and a mismatch drops the temp and retries
\* (192-195, 204) instead of publishing. lost is only ever set by Rename, so the
\* claim covers the replace transaction; a document writer re-reads nothing
\* (see StoreTmpWrite).
NoLostUpdate == lost = FALSE

\* 3. TrackedNeverWritten: a tracked verdict never results in the writer
\* changing the destination. fsedit.ts:172 throws TrackedPathError before any
\* attempt, assertWritableStore (137-138) throws for a credential store, and
\* storeBlock (130-131) hands saveState a block it returns instead of writing.
TrackedNeverWritten == (verdict = "tracked" /\ ~Overlay) => wrote = FALSE

\* 8. OverlayOnlyFlagged: with an overlay, a tracked path is replaced only
\* after its skip-worktree flag is set. The delete path never sets the flag, so a
\* delete of a tracked file breaks it too; a later delete by the outside writer is
\* not agentcfg's write.
OverlayOnlyFlagged == (verdict = "tracked" /\ wrote) => flag

\* 4. UnknownNeverWritten: an unknown verdict never results in a write either.
\* classify (fsedit.ts:55-61) answers unknown for a missing git, a timeout, a
\* failed command or any other exit, and the guard fails closed: 173
\* TrackedCheckError, 138 assertWritableStore, and storeBlock's
\* tracked-or-unknown branch (127-132).
UnknownNeverWritten == verdict = "unknown" => wrote = FALSE

\* 5. NoStrayTempOnFinish: a run that publishes, returns "no change", is
\* refused, deletes, reports a failure or reports a conflict has no temp file
\* left. The temp names are <path>.agentcfg-<pid> (fsedit.ts:186) and
\* <file>.<pid>.tmp (state.ts:32). Every shipped failure path removes its temp:
\* fsedit.ts:188-201 covers a throw from writeFile, chmod, the hook, the re-read
\* or the rename, and state.ts:36-43 covers a failed writeFileSync or
\* renameSync. A crash is exempt: the process is gone and nothing in the run can
\* remove what it left, because the temp name carries that process's pid. The
\* mutation file plants a leak at each site.
NoStrayTempOnFinish == pc \in Finished => tmp = Absent

\* 6. NoWriteWithoutChange: when the transform yields undefined, or the content
\* the file already holds, the file is not replaced at all (fsedit.ts:177-178).
\* same is only ever set by Transform, so the claim covers the replace
\* transaction: a document writer has no transform and always writes.
NoWriteWithoutChange == same = FALSE \/ wrote = FALSE

\* 7. BoundedRetry: a run that is under way either finishes or reports a
\* conflict, so it never loops. The loop is bounded by attempt < 2
\* (fsedit.ts:175) and the last mismatch throws EditConflictError (204).
BoundedRetry == (pc \notin {"idle", "crashed"}) ~> (pc \in Finished)

\* Reach predicates: one per state a property above depends on.
\* the re-read found the destination changed, so the attempt dropped its temp
RereadMismatch == pc = "cleanup"
\* the guard answered tracked / unknown and the run was refused
TrackedSeen == verdict = "tracked"
UnknownSeen == verdict = "unknown"
\* the temp write threw and the run reports a failure (fsedit.ts:189)
TempWriteFailed == pc = "failed" /\ failedAt = "tmpwrite"
\* a completed publish kept the destination's mode (fsedit.ts:187,190,196)
KeptMode == pc = "published" /\ dMode = PrivateMode
\* the concurrent write landed in each of the three windows
AdvBeforeRead == advAt = "before"
AdvDuringRead == advAt = "during"
AdvAfterPublish == pc = "published" /\ advAt = "after"
\* the transform asked for the removal and the rm ran (fsedit.ts:179-183)
Deleted == pc = "deleted"
\* a later run published after an earlier run failed
RecoveredAfterFailure == pc = "published" /\ failHistory
\* an overlay replaced a tracked file, and an overlay whose flag failed
OverlayPublished == pc = "published" /\ verdict = "tracked"
FlagFailed == pc = "failed" /\ failedAt = "flag"
\* the destination was absent, so stat gave no mode and chmod was skipped
\* (fsedit.ts:187,190)
NoModeToKeep == pc = "chmod" /\ mode = NoMode
====
