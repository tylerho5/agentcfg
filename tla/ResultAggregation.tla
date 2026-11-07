---- MODULE ResultAggregation ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one sync run's partial stage outcomes composed into one
   command result (src/output.ts Result) and the journal that run appends.

   One run, no threads. A program counter walks the stages in the order runSync
   executes them (pull, capture, commit, render, journal, finish); each native
   destination write is its own step, and the outcome of that write is what the
   effect row and the journal record. ResultAggregation.matrix lists the TLC
   runs; ResultAggregation.mutations lists the bugs the properties must detect.

   Question: after a run where some native writes succeeded, some failed, and a
   definition conflict or a failed commit may also be outstanding, does the
   result report the work that happened, keep each failed destination's
   before = after truthful, journal each applied row once, retain completed work
   under a later failure, and exit with the documented code?

   Sources followed:
     src/output.ts:1-70      Status, Effect (before/after, state applied |
                             planned | unchanged), Rendered (per-destination
                             outcome state applied | unchanged | failed), Result
                             (status, effect, needsYou, plannedExit)
     src/output.ts:123-135   exitCode(): conflict 3, refused 2, planned
                             plannedExit ?? 2, else needsYou.length ? 1 : 0
     src/sync.ts:29-30       Stage and StageState ("done" | "not_run" | "failed")
     src/sync.ts:64-73       RenderOutcome: what one destination's write did
     src/sync.ts:290-330     runSync/emptyResult/stage(): an empty effect, a stage
                             marked done, and a stage failure that pushes a need
                             and leaves earlier rows alone
     src/sync.ts:504-620     the render loops: an applied row per destination the
                             writers changed, "failed" when that destination's
                             write failed, "unchanged" when it already matched
     src/render/mcp.ts:468-507  applyMcp(): report() pushes a change plus an
                             applied outcome; fail() pushes only a failed outcome
     src/sync.ts:856-880     finish(): appendJournal over effect rows whose state
                             is not "unchanged", then status = conflict if a
                             DEDUPED need exists, else applied if changed is
                             non-empty, else no_change
     src/sync.ts:78          DEDUPED = {definition_conflict, managed_field_changed}
     src/commands/change.ts:341-402  apply(): writes the policy, marks those rows
                             applied, then commitAndRender
     src/commands/change.ts:406-437  refineConfig(): a destination the renderers
                             reported failed keeps before = after and stays
                             unchanged
     src/commands/change.ts:439-489  pushFailed()/commitAndRender(): a failed
                             commit or push adds a need and leaves the applied
                             rows in place; a rendered conflict sets
                             status = conflict
     src/commands/change.ts:491-510  restartNotes(): an applied config row for an
                             agent that does not reload live adds restart_required
     src/status.ts:105-290   status is read-only: every observation row uses
                             before = after and state unchanged
     src/journal.ts:9-35     JournalEvent and appendJournal(events)
     docs/cli-messages.md:5-37   five output lines, exit codes 0/1/2/3, "Keep
                             completed stages in a partial result", JSON envelope
     docs/spec.md:283-284    status values and exit codes 0/1/2/3

   Assumptions:
     - The run reaches its stages in one fixed order. Concurrent runs are
       excluded by the sync lock, so no interleaving is modelled.
     - A stage failure never aborts the run: runSync and commitAndRender record a
       need and keep going (src/sync.ts:302-310, src/commands/change.ts:462-482).
       Only the native write and the commit have a failure branch here.
     - A destination whose native state already equals Want needs no write: it is
       reported unchanged with no journal event (src/sync.ts:546, 610).
     - Destinations are interchangeable. The model has no item, agent or scope
       identity, so one row stands for one destination's whole effect.
     - The journal records the destination of each applied row. Production
       records item, agent and scope per effect row (src/sync.ts:860-866); the
       model keeps only the part a duplicate append or an applied-on-failure bug
       shows up in.
     - An outstanding definition conflict exists for the whole run or not at all
       (Conflict). The model does not say which field conflicts, and does not
       model DEDUPED's second code, managed_field_changed.
     - PlannedExit is Result.plannedExit: 0 or 2 for a dry run.
     - The run's status starts at "pending" and only Finish sets it, so the exit
       code function is checked on every state, including before it is decided.
       "refused" is in the exit table but no run here produces it: a pre-write
       refusal returns before any stage runs (src/commands/change.ts:341-350).
     - appendJournal succeeds. When it is blocked or throws, finish() marks the
       journal stage failed and records a need (src/sync.ts:867-879); the model
       has no failed stage and checks JournalOnce for the successful append.
     - RestartNote records restart_required before Finish; change.ts:491-510
       records it after the inner sync set status. The exit code is the same,
       because the status rule reads conflicts and rows, not restart needs.
*)
EXTENDS Naturals, Sequences, FiniteSets

\* Destinations: the native config destinations written this run, e.g. {d1, d2}
\* FailAt: the destinations whose native write fails
\* Want: the native state every destination wants, "enabled" in every run
\* Mode: "run" writes native config, "dryrun" only plans
\* Conflict: TRUE when capture holds an outstanding definition conflict
\* Enabled0: destinations already at Want when the run starts
\* PlannedExit: what a dry run exits with (Result.plannedExit, 0 or 2)
CONSTANTS Destinations, FailAt, Want, Mode, Conflict, Enabled0, PlannedExit

VARIABLES native, attempt, row, journal, needs, stage, status, exit, pc

vars == <<native, attempt, row, journal, needs, stage, status, exit, pc>>

Dryrun == Mode = "dryrun"

StageNames == {"pull", "render", "commit", "journal"}
NeedNames == {"failed", "conflict", "restart", "uncommitted"}
RowStates == {"none", "applied", "unchanged", "failed", "planned"}
NativeStates == {"absent", "enabled"}
AttemptStates == {"none", "ok", "fail"}
StatusNames == {"pending", "applied", "planned", "no_change", "conflict", "refused"}
Phases == {"pull", "capture", "commit", "render", "journal", "finish", "done"}

\* Each destination's native state before the run.
Start == [d \in Destinations |-> IF d \in Enabled0 THEN "enabled" ELSE "absent"]

AppliedRows == {d \in Destinations : row[d] = "applied"}
Journaled == {journal[i] : i \in 1..Len(journal)}
MarkDone(s) == [stage EXCEPT ![s] = "done"]

\* src/output.ts:123-135: the exit code of a result.
ExitFor(st, nd, pe) == CASE st = "conflict" -> 3
                          [] st = "refused" -> 2
                          [] st = "planned" -> pe
                          [] OTHER -> IF nd = {} THEN 0 ELSE 1

Init == /\ native = Start
        /\ attempt = [d \in Destinations |-> "none"]
        /\ row = [d \in Destinations |-> "none"]
        /\ journal = <<>>
        /\ needs = {}
        /\ stage = [s \in StageNames |-> "not_run"]
        /\ status = "pending"
        /\ exit = 0
        /\ pc = "pull"

\* The pull stage. A dry run plans from the local policy and runs no stage.
Pull == /\ pc = "pull"
        /\ pc' = "capture"
        /\ stage' = IF Dryrun THEN stage ELSE MarkDone("pull")
        /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit>>

\* Capture found an outstanding definition conflict, which finish() turns into
\* status conflict (src/sync.ts:873 with DEDUPED, src/sync.ts:410-427).
Capture == /\ pc = "capture"
           /\ pc' = "commit"
           /\ needs' = IF Conflict /\ ~Dryrun THEN needs \cup {"conflict"} ELSE needs
           /\ exit' = ExitFor(status, needs', PlannedExit)
           /\ UNCHANGED <<native, attempt, row, journal, stage, status>>

\* The commit either lands (stage done) or leaves the edits uncommitted, which
\* adds a need and keeps every row already applied (src/commands/change.ts:439-482).
Commit == /\ pc = "commit"
          /\ pc' = "render"
          /\ \/ /\ ~Dryrun /\ stage' = MarkDone("commit") /\ UNCHANGED needs
             \/ /\ ~Dryrun /\ needs' = needs \cup {"uncommitted"} /\ UNCHANGED stage
             \/ /\ Dryrun /\ UNCHANGED <<stage, needs>>
          /\ exit' = ExitFor(status, needs', PlannedExit)
          /\ UNCHANGED <<native, attempt, row, journal, status>>

\* One destination's native write (src/sync.ts:504-620, src/render/mcp.ts:468-507).
\* A write that is not needed reports unchanged; a write that throws reports
\* failed and leaves the file as it was; a write that lands reports applied.
Write(d) == /\ pc = "render"
            /\ ~Dryrun
            /\ row[d] = "none"
            /\ \/ /\ native[d] = Want
                  /\ row' = [row EXCEPT ![d] = "unchanged"]
                  /\ attempt' = [attempt EXCEPT ![d] = "ok"]
                  /\ UNCHANGED <<native, needs>>
               \/ /\ native[d] # Want
                  /\ d \in FailAt
                  /\ row' = [row EXCEPT ![d] = "failed"]
                  /\ attempt' = [attempt EXCEPT ![d] = "fail"]
                  /\ needs' = needs \cup {"failed"}
                  /\ UNCHANGED native
               \/ /\ native[d] # Want
                  /\ d \notin FailAt
                  /\ row' = [row EXCEPT ![d] = "applied"]
                  /\ attempt' = [attempt EXCEPT ![d] = "ok"]
                  /\ native' = [native EXCEPT ![d] = Want]
                  /\ UNCHANGED needs
            /\ exit' = ExitFor(status, needs', PlannedExit)
            /\ UNCHANGED <<journal, stage, status, pc>>

\* A dry run plans a row per destination and writes nothing (src/status.ts:297).
DryRun(d) == /\ pc = "render"
             /\ Dryrun
             /\ row[d] = "none"
             /\ row' = [row EXCEPT ![d] = "planned"]
             /\ UNCHANGED <<native, attempt, journal, needs, stage, status, exit, pc>>

\* The render loop is over: every destination has a row.
RenderDone == /\ pc = "render"
              /\ \A d \in Destinations : row[d] # "none"
              /\ pc' = IF Dryrun THEN "finish" ELSE "journal"
              /\ stage' = IF Dryrun THEN stage ELSE MarkDone("render")
              /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit>>

\* An agent that does not reload live needs a restart before an applied config
\* row is visible (src/commands/change.ts:491-510).
RestartNote == /\ pc = "journal"
               /\ AppliedRows # {}
               /\ "restart" \notin needs
               /\ needs' = needs \cup {"restart"}
               /\ exit' = ExitFor(status, needs', PlannedExit)
               /\ UNCHANGED <<native, attempt, row, journal, stage, status, pc>>

\* One journal event for one applied row (src/sync.ts:860-866).
Journal(d) == /\ pc = "journal"
              /\ row[d] = "applied"
              /\ d \notin Journaled
              /\ journal' = Append(journal, d)
              /\ UNCHANGED <<native, attempt, row, needs, stage, status, exit, pc>>

JournalDone == /\ pc = "journal"
               /\ AppliedRows \subseteq Journaled
               /\ pc' = "finish"
               /\ stage' = MarkDone("journal")
               /\ UNCHANGED <<native, attempt, row, journal, needs, status, exit>>

\* finish(): a conflict wins, then completed work, then nothing to do.
Outcome == IF Conflict \/ "conflict" \in needs THEN "conflict"
           ELSE IF AppliedRows # {} THEN "applied"
           ELSE "no_change"

ResultStatus == IF Dryrun THEN "planned" ELSE Outcome

Finish == /\ pc = "finish"
          /\ pc' = "done"
          /\ status' = ResultStatus
          /\ exit' = ExitFor(status', needs, PlannedExit)
          /\ UNCHANGED <<native, attempt, row, journal, needs, stage>>

\* Stutter at the end so that a finished run is not a deadlock.
Done == /\ pc = "done" /\ UNCHANGED vars

Next == \/ Pull \/ Capture \/ Commit \/ RenderDone \/ RestartNote \/ JournalDone \/ Finish \/ Done
        \/ \E d \in Destinations : Write(d) \/ DryRun(d) \/ Journal(d)

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* T1: every variable keeps its declared domain.                           *)
(***************************************************************************)
TypeOK == /\ native \in [Destinations -> NativeStates]
          /\ attempt \in [Destinations -> AttemptStates]
          /\ row \in [Destinations -> RowStates]
          /\ journal \in Seq(Destinations)
          /\ needs \subseteq NeedNames
          /\ stage \in [StageNames -> {"done", "not_run"}]
          /\ status \in StatusNames
          /\ exit \in 0..3
          /\ pc \in Phases

(***************************************************************************)
(* T2: an applied row means a write landed, the destination now holds what  *)
(* it wants, and its state before the run differed from Want. A destination *)
(* that already matched needs no write and is never reported applied.       *)
(***************************************************************************)
AppliedNeedsWrite == \A d \in Destinations :
  row[d] = "applied" => attempt[d] = "ok" /\ native[d] = Want /\ Start[d] # Want

(***************************************************************************)
(* T3: a failed row reports the state the destination had before the run,  *)
(* so before = after is truthful.                                          *)
(***************************************************************************)
FailedKeepsBefore == \A d \in Destinations :
  row[d] = "failed" => attempt[d] = "fail" /\ native[d] = Start[d]

(***************************************************************************)
(* T4: the journal holds exactly one event per applied row and none for a  *)
(* row that is not applied.                                                *)
(***************************************************************************)
JournalOnce == /\ \A i \in 1..Len(journal) : row[journal[i]] = "applied"
               /\ \A i, j \in 1..Len(journal) : i # j => journal[i] # journal[j]
               /\ (stage["journal"] = "done" =>
                     /\ Len(journal) = Cardinality(AppliedRows)
                     /\ \A d \in AppliedRows : d \in Journaled)

(***************************************************************************)
(* T5: conflict wins. status conflict means exit 3, a run with an          *)
(* outstanding conflict ends in conflict however much else was applied,    *)
(* and exit 3 is never downgraded later.                                   *)
(***************************************************************************)
ConflictPrecedence ==
  /\ [](status = "conflict" => exit = 3)
  /\ []((~Dryrun /\ Conflict /\ pc = "done") => status = "conflict")
  /\ [](exit = 3 => [](exit = 3))

(***************************************************************************)
(* T6: work that completed stays completed. No later step, including a     *)
(* conflict or a failed commit, takes an applied row away.                 *)
(***************************************************************************)
CompletedWorkRetained == \A d \in Destinations :
  [](row[d] = "applied" => [](row[d] = "applied"))

(***************************************************************************)
(* T7: the exit code is the documented function of the result.             *)
(***************************************************************************)
ExitAgrees == exit = ExitFor(status, needs, PlannedExit)

(***************************************************************************)
(* T8: a dry run is read-only. Native config never changes and no event is *)
(* journaled.                                                             *)
(***************************************************************************)
ReadOnlyNoMutation == Dryrun => native = Start /\ Len(journal) = 0

(***************************************************************************)
(* Reach predicates: the states the properties above are about.            *)
(***************************************************************************)
ReachPartialOutcome ==
  \E d, e \in Destinations : d # e /\ row[d] = "applied" /\ row[e] = "failed"

ReachConflictKept == status = "conflict" /\ AppliedRows # {}

ReachPlanned == Dryrun /\ (\E d \in Destinations : row[d] = "planned") /\ Len(journal) = 0
====
