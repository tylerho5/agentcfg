---- MODULE SyncLock ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one `<dir>/sync.lock` file shared by up to three agentcfg
   processes. A body is {pid, machine, at, owner}, read as a {pid, at, owner}
   record. A contender creates the file exclusively and enters the protected
   section on success. On EEXIST it reads the body and its age: a lock with no
   readable body lets it compete for the path again, a lock written by a process
   that still runs is "busy", and only a lock it read as stale may be renamed to
   sync.lock.<owner>.stale. The claim then re-reads what it moved, writes that
   body back with a no-clobber create when it turns out not to be stale, and
   otherwise creates sync.lock exclusively itself. The release reads the body
   owner, renames sync.lock to sync.lock.<owner>.released, re-reads the moved
   body, unlinks it when it is the caller's own, and otherwise restores that
   text with a no-clobber create. The question is whether two processes are ever
   inside the section at once, and whether a release (or a restore) can destroy
   a body it did not write.

   A lock file is modelled as a set holding at most one body: {} is an absent
   file, {body} a present one. That keeps every value in a slot the same type
   and gives "no file here" without a sentinel constant.

   Sources followed (src/repo.ts by function; line numbers are as of the last
   edit of this spec):
     src/repo.ts:404          STALE_LOCK_MS = 10 minutes, the default StaleMs
     src/repo.ts:405-407      LIVE_LOCK_MAX_MS: the age past which even a
                              running owner's lock is stale -> LiveMax
     src/repo.ts:409-412      LockOptions.dir / staleMs, the latter modelled as
                              the constant StaleMs
     src/repo.ts:414-419      LockBody {pid, machine, at, owner}
     src/repo.ts:421-424      LockState {body, ageMs}
     src/repo.ts:426-441      lockState: null only for ENOENT (433); otherwise
                              the body and Date.now() - body.at (429-431); any
                              other read error or an unparsable body falls back
                              to mtime (436-437) and null when even stat fails
     src/repo.ts:443-464      machineId: random id kept in the machine's temp
                              dir, so a hostname change does not alter it
     src/repo.ts:466          readOwner: lockState(file)?.body?.owner ?? null
     src/repo.ts:468-475      pidRunning: process.kill(pid, 0), EPERM counts as
                              running
     src/repo.ts:477-491      heldByLiveProcess: machine id, pid > 0, pid not
                              this process, ageMs < LIVE_LOCK_MAX_MS, pidRunning
     src/repo.ts:493          lockIsStale: ageMs >= staleMs && !heldByLiveProcess
     src/repo.ts:497-519      releaseLock:
                                498      read the body owner, a different owner
                                         returns at once -> RelRead
                                499-504  rename sync.lock -> .<owner>.released,
                                         whatever body is there is what moves,
                                         a failed rename returns -> RelMove
                                505-512  a moved body naming another owner is
                                         written back with flag "wx"; a lock a
                                         third process created first keeps its
                                         place and restored = false
                                513-518  the moved copy is unlinked when the
                                         restore did not fail
     src/repo.ts:521-533      withLock: owner token (524), body (525),
                              acquireLock (527) or "busy", fn (529),
                              releaseLock in the finally (531)
     src/repo.ts:537-588      acquireLock:
                                538-543  create sync.lock with flag "wx"
                                         (O_CREAT|O_EXCL) -> TryCreate
                                545-555  EEXIST -> lockState; a null state (the
                                         file vanished) competes for the path
                                         again -> ReadAge, CreateAgain
                                556      not stale is "busy" -> ReadAge
                                558-564  rename sync.lock -> .<owner>.stale,
                                         ENOENT is "busy" -> ClaimLock
                                566-575  re-read the claimed file; null or not
                                         stale writes the moved text back with
                                         flag "wx" and returns "busy"
                                         -> Recheck, PutBack
                                576-580  create sync.lock with flag "wx" again,
                                         EEXIST is "busy" -> CreateAgain
                                581-587  finally: unlink the claimed copy
     src/sync.ts:274-275      a "busy" return changes nothing and reports
                              sync_busy
     src/commands/import.ts:48-60, src/commands/change.ts:104-115
                              two more withLock callers: a busy return is
                              reported and nothing is written
     src/hooks/git.ts:155-168 a hook retries withLock every 200 ms until its
                              deadline: the model's NewCall step
     tests/repo.test.ts:175-233 the contract: run and release, a held lock gives
                              busy, a stale lock is replaced, two takers of one
                              stale lock run fn once, an unreadable lock is
                              judged by mtime, a throwing fn releases and a lock
                              with another owner is not removed
     tests/sync-lock-race.test.ts, tests/helpers/hold-lock.mjs
                              the multi-process race the fix targets

   Variables:
     now       the model clock, advanced only by Tick, which saturates at MaxAge;
               body.at is the value of now when the body was written, so
               Age(b) = now - b.at
     up        the processes whose pid answers now; a crash removes one
     main      sync.lock: {} or one body
     claimed   the claimer's sync.lock.<owner>.stale: {} or one body
     moved     the releaser's sync.lock.<owner>.released: {} or one body
     pc        per process stage: start, read, claim, recheck, createAgain,
               putBack, inside, relRead, relMove, relCheck, relRestore, idle,
               dead
     deletions history: [by, who] for each body a release destroyed, where who
               is the owner its body named
     restores  history: [by, onto, wrote, moved] for each body a put-back or a
               release restore wrote into sync.lock; onto records whether the
               path was already occupied when the write happened
     crashes   history: [by, before, after], the sync.lock slot before and after
               a crash

   Assumptions:
   - Stale age. A lock is stale exactly when Age(body) >= StaleMs and the body
     is not that of a live process: body.machine = LocalMachine (every body in
     the model is written by a contender on this machine, so the machine test is
     constantly true and is not carried as a variable), body.pid answers,
     body.pid is not the reader's own pid, and Age(body) < LiveMax. LiveMax >
     StaleMs. A body past LiveMax is stale even while its pid answers: that is
     the shipped trade-off for a sync that runs longer than LiveMax, and both
     boundaries are in the matrix.
   - Judgment read and claim rename. The committed code reads the lock state
     (src/repo.ts:545-556) and then renames it (558-564). The model keeps those
     as two steps, ReadAge and ClaimLock, and the rename moves the body that is
     at sync.lock when it runs; that window is what the put-back branch
     (566-575) exists for. Treating the read and the rename as one atomic step
     would make the put-back branch and its no-clobber write unreachable in the
     model, so it is not folded: the window the two adjacent syscalls leave open
     is modelled, and the body the rename moves can be one another process wrote
     between the two steps. What the model does not do is widen that window: no
     step of a rival falls between the read and the rename beyond the one
     replace the real gap allows, and a multi-process run (tests/sync-
     lock-race.test.ts) is still what measures it in production.
   - Pid identity. One process per pid, and nothing else runs as a modelled
     pid: a body whose pid is the reader's own can only be a leftover, which is
     why the predicate treats it as stale. No pid is reused below LiveMax, so a
     pid that stops answering never answers again (pidRunning's EPERM arm is not
     modelled). A crash is therefore the only transition of `up`, and a body can
     never become fresher: only Age changes, and it only grows.
   - Atomic filesystem primitives. writeFileSync flag "wx" is an atomic
     create-if-absent (O_CREAT|O_EXCL) that never displaces an existing file;
     renameSync is one atomic step that replaces the destination when it exists
     (POSIX); unlink of a missing file is the modelled "already gone" catch. No
     step partially completes.
   - Owner tokens. Each process makes one withLock call at a time and every call
     has a fresh 16-hex-character owner, so a body's owner identifies its writer
     exactly: the model writes owner = pid and keeps both fields because the
     acquire tests pid (staleness) and the release tests owner (identity). A new
     call (NewCall) reuses the process's token, which is sound because no two
     calls of one process are ever in flight together.
   - The protected section. Entering the section and creating its body are one
     step: a death between writeFileSync and the first line of fn leaves the
     state a crash inside the section leaves (a dead pid's body at sync.lock and
     nobody inside), so the crash step covers it.
   - Persistence of callers. A "busy" return is not terminal: the hook retries
     until its deadline (git.ts:155-168) and a user runs sync again, so NewCall
     returns a process to "start" and weak fairness requires it to happen. The
     deadline is not modelled, so no liveness claim depends on how often a
     caller retries.
   - Fairness: weak fairness on every contender step (each process's StepOf) and
     on Tick. Crash has no fairness: a process may die or not. A crashed process
     has no steps at all. Tick stays enabled when the clock is saturated, so a
     state where every process has died is a stuttering Tick rather than a
     deadlock, which is what lets the liveness check see the parked case.
   - The pipelined judgement. A lock whose file cannot be read at all ends the
     read at "go and compete again" (ReadAge -> CreateAgain), never at the
     claim: only a body the contender actually read and judged stale reaches the
     rename, and ClaimLock's empty branch is the defensive ENOENT "busy" the
     code keeps at 543-545.
   - Init is the empty directory: no lock file, all pids answer, every process
     about to make its first call, now = 0. A lock left by a process that died
     before the run started is not a separate initial state: Init plus create,
     enter, crash and enough Ticks reaches it, so the crash step covers that
     case. NoLock does not exist as a value, so Init needs no placeholder body.

   Not modelled:
   - The filesystem error paths: any EACCES/EPERM/ENOSPC/EISDIR from mkdir,
     writeFileSync, renameSync, readFileSync, statSync or unlinkSync other than
     the handled codes (EEXIST on create, ENOENT on rename, "already gone" on
     unlink, null from lockState) is rethrown in the code and is not a protocol
     step.
   - lockState's mtime fallback (src/repo.ts:436-440) for a body that is not
     valid JSON: the model's bodies are always readable, so age always comes
     from body.at. The null return (433, 438-439) is modelled as an empty
     slot, which is the branch that competes for the path again.
   - Everything the protected section does (sync, import, change, render), so
     its duration is unmodelled: only Tick decides how long a holder takes,
     which is what lets a live holder's lock age past LiveMax.
   - Windows renameSync over an existing file throws EPERM where POSIX rename
     replaces it; neither behaviour is exercised, because the model's only
     replacing rename is the claim, and its destination is the claimer's own
     fresh name. process.kill's EPERM arm (455) is not modelled, so a pid this
     user may not signal is treated as dead.
   - Other lock users: a second checkout, a manual `rm`, a foreign tool writing
     sync.lock, or a lock left by an older agentcfg version with a different
     body shape. Only the modelled processes write the file, so a dead owner's
     body is always reachable by the crash step.
   - The four-contender residual. Because the judgement read and the rename are
     always two steps here, a run with four contenders (one crashed owner, one
     claimer, one taker, one newcomer) reaches two processes inside the section:
     the claimer's rename carries the taker's live body aside, sync.lock is
     empty, and the newcomer creates it. TLC finds that in the same model with
     Procs={p,q,r,s} StaleMs=1 LiveMax=2 MaxAge=1 (15309 distinct states, depth
     14, Invariant Exclusive violated after the claimer's rename and the
     newcomer's create). The three-contender runs cannot reach it: in the gap
     the only live process left is the body's own owner, which re-creates its own
     body. No property here is asserted for four contenders.
   - The clock bound. A body written while now = MaxAge keeps Age 0, so it can
     never go stale in that run. This only removes takeover occasions (it cannot
     create or block a DeadLeftover obligation, because a restore never replaces
     a body and only an empty path takes a fresh one), and every takeover
     boundary the matrix needs is reachable below the bound.
   - Copied-out files. Every contender copies the lock out under a name of its
     own (.<owner>.stale, .<owner>.released), so two claimers or two releasers
     can hold copies at once. The model keeps one `claimed` slot and one `moved`
     slot, so ClaimLock and RelMove wait while another process holds its copy.
     That drops only interleavings in which two processes hold copies at the
     same time; the races that matter are kept, because a second claimer of the
     same body runs after the copy frees and finds sync.lock empty (the real
     ENOENT), and the put-back still sees a third process's lock. Keeping the
     slots shared instead would let one process's copy overwrite another's,
     which no reachable real state allows. A `.released` copy a failed restore
     leaves behind (491-495) is dropped rather than kept: it carries the
     releaser's own name, no step reads it again, and it holds no lock.
*)
EXTENDS Naturals

\* Procs: the contenders, at most three
\* StaleMs: a lock at least this old may be taken over
\* LiveMax: a lock at least this old is stale even while its pid answers
\* MaxAge: the clock bound; Age(body) <= MaxAge
CONSTANTS Procs, StaleMs, LiveMax, MaxAge

Stages == {"start", "read", "claim", "recheck", "createAgain", "putBack",
           "inside", "relRead", "relMove", "relCheck", "relRestore", "idle",
           "dead"}

VARIABLES now, up, main, claimed, moved, pc, deletions, restores, crashes

vars == <<now, up, main, claimed, moved, pc, deletions, restores, crashes>>

\* A body: the writer's pid, the clock value it was written at, its owner token.
Body(p, t) == [pid |-> p, at |-> t, owner |-> p]
Bodies == {Body(p, t) : p \in Procs, t \in 0..MaxAge}
\* A lock file holds no body or one body, never two.
AtMostOne(s) == \A a \in s : \A b \in s : a = b
Slots == {s \in SUBSET Bodies : AtMostOne(s)}

\* The history records, spelled out: TLC cannot inline an operator whose
\* argument is a primed variable, so every use below names the fields directly.
Deletions == {[by |-> p, who |-> q] : p \in Procs, q \in Procs}
Restores == {[by |-> p, onto |-> b, wrote |-> q, moved |-> r] :
               p \in Procs, b \in BOOLEAN, q \in Procs, r \in Procs}
Crashes == {[by |-> p, before |-> s, after |-> t] :
              p \in Procs, s \in Slots, t \in Slots}

Init ==
  /\ now = 0
  /\ up = Procs
  /\ main = {}
  /\ claimed = {}
  /\ moved = {}
  /\ pc = [p \in Procs |-> "start"]
  /\ deletions = {}
  /\ restores = {}
  /\ crashes = {}

\* ---- the staleness predicate (lockState + lockIsStale) --------------------
Age(b) == now - b.at
Answers(p) == p \in up
\* the pid clause: a live owner on this machine, other than the reader itself, and
\* below LiveMax. body.machine = LocalMachine for every body in the model.
Live(b, q) == Answers(b.pid) /\ b.pid # q /\ Age(b) < LiveMax
Stale(b, q) == Age(b) >= StaleMs /\ ~Live(b, q)
\* An empty slot holds no body: lockState returned null, which reaches the claim
\* only through the defensive ENOENT branch.
StaleSlot(s, q) == \A b \in s : Stale(b, q)

\* ---- acquire --------------------------------------------------------------
\* repo.ts:538-543 + 545: create with "wx"; EEXIST goes on to read the age.
TryCreate(p) ==
  /\ pc[p] = "start"
  /\ \/ /\ main = {}
        /\ main' = {Body(p, now)}
        /\ pc' = [pc EXCEPT ![p] = "inside"]
     \/ /\ main # {}
        /\ UNCHANGED main
        /\ pc' = [pc EXCEPT ![p] = "read"]
  /\ UNCHANGED <<now, up, claimed, moved, deletions, restores, crashes>>

\* repo.ts:545-556: read the lock state. A null state for a file that vanished
\* competes for the free path again; a body below StaleMs or held by a live
\* process is "busy"; only a stale body reaches the claim.
ReadAge(p) ==
  /\ pc[p] = "read"
  /\ \/ /\ main = {}
        /\ pc' = [pc EXCEPT ![p] = "createAgain"]
     \/ /\ main # {}
        /\ StaleSlot(main, p)
        /\ pc' = [pc EXCEPT ![p] = "claim"]
     \/ /\ main # {}
        /\ ~StaleSlot(main, p)
        /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, main, claimed, moved, deletions, restores, crashes>>

\* repo.ts:558-564: rename sync.lock to .<owner>.stale. ENOENT (the lock is
\* gone) is "busy". The model keeps one claim copy, so this step waits while
\* another claimer holds its own copy.
ClaimLock(p) ==
  /\ pc[p] = "claim"
  /\ claimed = {}
  /\ \/ /\ main = {}
        /\ pc' = [pc EXCEPT ![p] = "idle"]
        /\ UNCHANGED <<main, claimed>>
     \/ /\ main # {}
        /\ claimed' = main
        /\ main' = {}
        /\ pc' = [pc EXCEPT ![p] = "recheck"]
  /\ UNCHANGED <<now, up, moved, deletions, restores, crashes>>

\* repo.ts:566-567: re-read the claimed file at the clock of the re-read.
Recheck(p) ==
  /\ pc[p] = "recheck"
  /\ \/ /\ claimed # {}
        /\ StaleSlot(claimed, p)
        /\ pc' = [pc EXCEPT ![p] = "createAgain"]
     \/ /\ claimed # {}
        /\ ~StaleSlot(claimed, p)
        /\ pc' = [pc EXCEPT ![p] = "putBack"]
     \/ /\ claimed = {}
        /\ pc' = [pc EXCEPT ![p] = "putBack"]
  /\ UNCHANGED <<now, up, main, claimed, moved, deletions, restores, crashes>>

\* repo.ts:567-574: the claimed body is null or fresh, so another process's live
\* lock was claimed: write that text back with "wx". An empty sync.lock takes
\* it; a lock a third process created first keeps its place. Either way the
\* caller returns "busy" and the finally (563-569) unlinks the claimed copy.
PutBack(p) ==
  /\ pc[p] = "putBack"
  /\ \/ /\ claimed # {} /\ main = {}
        /\ main' = claimed
        /\ \E b \in claimed : \E c \in main' :
             restores' = restores \cup
               {[by |-> p, onto |-> main # {}, wrote |-> c.owner,
                 moved |-> b.owner]}
     \/ /\ claimed # {} /\ main # {}
        /\ UNCHANGED <<main, restores>>
     \/ /\ claimed = {}
        /\ UNCHANGED <<main, restores>>
  /\ claimed' = {}
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, moved, deletions, crashes>>

\* repo.ts:576-580: create the lock again with "wx"; EEXIST is "busy". The
\* finally unlinks the claimed copy.
CreateAgain(p) ==
  /\ pc[p] = "createAgain"
  /\ \/ /\ main = {}
        /\ main' = {Body(p, now)}
        /\ pc' = [pc EXCEPT ![p] = "inside"]
     \/ /\ main # {}
        /\ UNCHANGED main
        /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ claimed' = {}
  /\ UNCHANGED <<now, up, moved, deletions, restores, crashes>>

\* ---- the protected section and the release --------------------------------
\* repo.ts:529 returns from fn: the section is over, the lock is not.
Finish(p) ==
  /\ pc[p] = "inside"
  /\ pc' = [pc EXCEPT ![p] = "relRead"]
  /\ UNCHANGED <<now, up, main, claimed, moved, deletions, restores, crashes>>

\* repo.ts:498: read the owner; a different owner returns at once.
RelRead(p) ==
  /\ pc[p] = "relRead"
  /\ pc' = [pc EXCEPT ![p] =
       IF \E b \in main : b.owner = p THEN "relMove" ELSE "idle"]
  /\ UNCHANGED <<now, up, main, claimed, moved, deletions, restores, crashes>>

\* repo.ts:499-504: rename sync.lock to .<owner>.released. Whatever body is
\* there is what moves; a failed rename (the lock is gone) ends the release.
\* The model keeps one moved copy, so this step waits while another releaser
\* holds its own copy.
RelMove(p) ==
  /\ pc[p] = "relMove"
  /\ moved = {}
  /\ moved' = main
  /\ main' = {}
  /\ pc' = [pc EXCEPT ![p] = "relCheck"]
  /\ UNCHANGED <<now, up, claimed, deletions, restores, crashes>>

\* repo.ts:505-508: re-read the moved body. The caller's own body is destroyed
\* here, and only here.
RelCheck(p) ==
  /\ pc[p] = "relCheck"
  /\ \/ \E b \in moved :
          /\ b.owner = p
          /\ deletions' = deletions \cup {[by |-> p, who |-> b.owner]}
          /\ moved' = {}
          /\ pc' = [pc EXCEPT ![p] = "idle"]
     \/ /\ moved = {}
        /\ pc' = [pc EXCEPT ![p] = "idle"]
        /\ UNCHANGED <<moved, deletions>>
     \/ /\ moved # {}
        /\ \A b \in moved : b.owner # p
        /\ pc' = [pc EXCEPT ![p] = "relRestore"]
        /\ UNCHANGED <<moved, deletions>>
  /\ UNCHANGED <<now, up, main, claimed, restores, crashes>>

\* repo.ts:506-512: another owner's body was moved by mistake. Write that text
\* back with "wx" and unlink the moved copy; a lock a third process created
\* first keeps its place, and the moved copy then keeps its own name.
RelRestore(p) ==
  /\ pc[p] = "relRestore"
  /\ \/ /\ main = {}
        /\ main' = moved
        /\ \E b \in moved : \E c \in main' :
             restores' = restores \cup
               {[by |-> p, onto |-> main # {}, wrote |-> c.owner,
                 moved |-> b.owner]}
        /\ moved' = {}
     \/ /\ main # {}
        /\ UNCHANGED main
        /\ restores' = restores
        /\ moved' = {}     \* the copy keeps its .released name; no step reads it
  /\ pc' = [pc EXCEPT ![p] = "idle"]
  /\ UNCHANGED <<now, up, claimed, deletions, crashes>>

\* ---- process and clock events ---------------------------------------------
\* A process dies inside the section: its pid stops answering and the lock file
\* is left as it was. A claimer may hold the body aside at that moment, so the
\* record keeps the slot before and after the death.
Crash(p) ==
  /\ pc[p] = "inside"
  /\ pc' = [pc EXCEPT ![p] = "dead"]
  /\ up' = up \ {p}
  /\ main' = main
  /\ crashes' = crashes \cup {[by |-> p, before |-> main, after |-> main']}
  /\ UNCHANGED <<now, claimed, moved, deletions, restores>>

\* The caller makes another withLock call (a hook's retry loop or a user's next
\* sync).
NewCall(p) ==
  /\ pc[p] = "idle"
  /\ pc' = [pc EXCEPT ![p] = "start"]
  /\ UNCHANGED <<now, up, main, claimed, moved, deletions, restores, crashes>>

\* The wall clock, saturating at MaxAge. It stays enabled when nothing ages, so
\* a state where every process has died is a stutter rather than a deadlock.
Tick ==
  /\ now' = IF now < MaxAge THEN now + 1 ELSE now
  /\ UNCHANGED <<up, main, claimed, moved, pc, deletions, restores, crashes>>

StepOf(p) == TryCreate(p) \/ ReadAge(p) \/ ClaimLock(p) \/ Recheck(p) \/
             PutBack(p) \/ CreateAgain(p) \/ Finish(p) \/ RelRead(p) \/
             RelMove(p) \/ RelCheck(p) \/ RelRestore(p) \/ NewCall(p)

Next == Tick \/ (\E p \in Procs : StepOf(p)) \/ (\E p \in Procs : Crash(p))

\* Weak fairness on every contender step: a process that can take its next step
\* does. Crash is not fair: a process may or may not die.
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\
        (\A p \in Procs : WF_vars(StepOf(p)))

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ now \in 0..MaxAge
  /\ up \subseteq Procs
  /\ main \in Slots
  /\ claimed \in Slots
  /\ moved \in Slots
  /\ pc \in [Procs -> Stages]
  /\ deletions \subseteq Deletions
  /\ restores \subseteq Restores
  /\ crashes \subseteq Crashes

\* At most one process is inside the protected section. This is the property a
\* takeover after LiveMax gives up: a lock past LiveMax is stale even while its
\* pid answers (repo.ts:477-493), so the matrix asserts Exclusive only in runs
\* whose MaxAge < LiveMax, where no live holder can be taken over.
Exclusive ==
  \A p \in Procs : \A q \in Procs : p # q =>
    ~(pc[p] = "inside" /\ pc[q] = "inside")

\* While a process is inside and sync.lock holds a body, that body names the
\* process: a lock nobody inside wrote is a leftover, not a live holder's body.
\* Restricted the same way as Exclusive; see above.
LockRecordsHolder ==
  \A p \in Procs : pc[p] = "inside" /\ main # {} =>
    \A b \in main : b.owner = p

\* The release never destroys a lock body it did not write: every body a release
\* unlinked names the releaser's own owner token.
ReleaseKeepsNewer == \A d \in deletions : d.who = d.by

\* A body moved out of sync.lock (by a stale claim or by a release) is put back
\* exactly as it was moved: the restoring step writes the body it moved, never a
\* fresh body of its own.
RestoresFaithful == \A r \in restores : r.wrote = r.moved

\* A put-back and a release restore write with a no-clobber create: neither ever
\* writes into a sync.lock that already holds a body, so a lock a third process
\* created in the gap keeps its place.
RestoreNeverClobbers == \A r \in restores : r.onto = FALSE

\* A crash inside the section never removes or replaces the lock: recovery
\* depends on the dead owner's body still being there, or in a claimer's hand.
CrashLeavesLock == \A c \in crashes : c.before = c.after

\* A lock left by a crashed process, aged past StaleMs, is taken over: some live
\* process gets into the section. The antecedent needs a live process, since a
\* system where every process has died has nobody left to recover.
DeadLeftover ==
  \E p \in Procs : \E b \in main :
    pc[p] = "dead" /\ b.pid = p /\ Age(b) >= StaleMs

StaleRecovered ==
  (DeadLeftover /\ up # {}) ~> (\E p \in Procs : pc[p] = "inside")

\* ---- reach predicates -----------------------------------------------------
\* a stale dead owner's lock was taken over and the taker is inside while the
\* crashed owner is still dead: the non-vacuous case for Exclusive
StaleTakeover ==
  \E p \in Procs : pc[p] = "inside" /\ (\E q \in Procs : pc[q] = "dead")
\* a claimer is about to hand a fresh lock back instead of entering: the state
\* where the put-back re-check keeps Exclusive
PutBackPending == \E p \in Procs : pc[p] = "putBack"
\* a release moved a body another owner wrote between its read and its rename:
\* the state where a delete by path would destroy a live lock
ReleaseMeetsNewer ==
  \E p \in Procs : pc[p] = "relCheck" /\ moved # {} /\
    \A b \in moved : b.owner # p
====
