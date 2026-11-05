---- MODULE ClaudeRetry ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one Claude MCP surface (claude:user) holding one entry per
   name in Names, across repeated serialized syncs. A sync may skip capture
   (hold), it captures the native surface, plans a reconcile and runs the
   claude CLI (remove, add-json), whose calls may fail for a bounded number of
   calls. Two environment events change the surface between runs: the user
   removes an entry they no longer want, and claude puts an entry agentcfg
   owns back on the surface. The question is whether an absence agentcfg
   caused (a remove whose add failed) is ever captured as the user's removal,
   and whether a genuine user removal is captured rather than swallowed.

   Sources followed (the integrated pending-add protocol):
     src/sync.ts:274-275          withLock: a racing sync returns sync_busy and
                                  changes nothing
     src/sync.ts:427-453          the capture stage: runs on a draft state and
                                  lands its ownership and marker writes only
                                  when the stage completes (446); a refused
                                  capture leaves the previous markers in place
     src/sync.ts:296,451          captured = a completed capture stage
     src/sync.ts:588,599          planMcp/applyMcp with hold = !captured
     src/capture.ts:288-289       pendingAddAt is read, then markers for names
                                  back on the surface are dropped; the loop
                                  below still tests the pre-prune list
     src/capture.ts:290-303       the deny loop: an owned name absent from the
                                  surface and not in that marker list loses its
                                  ownership (293) and, when the rule still
                                  makes it visible, gains a deny rule (296-302)
     src/capture.ts:311           setOwned after the surface loop
     src/surfaces.ts:42-50        ownership encoding mcp:<location>#<name>,
                                  ownedAt/setOwned
     src/surfaces.ts:72-86        pending markers mcppending:<location>:<name>
     src/render/mcp.ts:98-139     reconcile; the hold branch (118-120) skips an
                                  owned absence only while it carries no marker
     src/render/mcp.ts:167-170    preview: ownedAt + claudeCurrent, with
                                  pendingAddAt passed as reconcile's retry list
     src/render/mcp.ts:434-441    plan is quiet only when no marker remains, so
                                  a marker always produces an apply
     src/render/mcp.ts:538-563    the Claude apply path: present = current keys,
                                  keep() on missing/failed/collide (543-553),
                                  pending = state markers kept only for names
                                  absent from current, plus res.pendingAdd
                                  (559), minus success, collide and undemanded
                                  names (560), then setOwned (562)
     src/agents/claude.ts:37-46   claudeCurrent: an unreadable file, or ENOENT
                                  with nothing owned, falls back to what
                                  agentcfg owns, so an absent file reads as an
                                  absent entry
     src/agents/claude.ts:71-79   the remove loop for names the policy drops
     src/agents/claude.ts:80-107  for each r.set name: the present-check remove
                                  (82-94), then add-json (95-107); a marker is
                                  reported only when that remove succeeded
                                  (101, 106), so a remove that fails leaves no
                                  marker and a fresh add failure strands nothing
     src/exec.ts:83               commandMissing: a thrown ENOENT is the same
                                  absent-entry outcome as a non-zero exit

   Hash classes: "v1" is the definition agentcfg owns, "v2" the definition
   agentcfg.toml asks for, "none" no entry. The model stores classes, not
   hashes, because every comparison in the code is equality. A present entry
   is always the one agentcfg owns: a foreign definition (a hand edit) is a
   reconcile conflict, not a state this protocol reaches.

   Variables:
     pc        the running sync's stage: idle, capture, plan, render,
               cliRemove, cliAdd, persist
     cur       the name a CLI call is running for
     todo      the names reconcile put in r.set, still to do this run
     removals  the names reconcile put in r.remove, still to do this run
     removed   names this run's present-check remove took off the surface
     hold      this run skipped capture (!captured)
     holds     held runs the environment may still take
     native    hashes(servers) of the surface at the apply read
     owned     ownedAt(state, loc): the mcp:<loc>#<name> entries
     pending   pendingAddAt(state, loc): the mcppending:<loc>:<name> keys
     nextOwn   own = { ...r.own } before setOwned (mcp.ts:543-562)
     nextPending  the marker set built at mcp.ts:559
     heldNames  the names reconcile put in r.held (mcp.ts:118-120), which the
               plan reports as removal_pending
     policy    given (desired with definition v2), dropped (the definition is
               gone, so reconcile removes it) or denied (capture wrote a deny
               rule for a user removal)
     budget    CLI calls that still fail
     staleSince[n]  claude put n back on the surface since the last run and no
               run has read the surface since
     reappearedAt[n]  n came back on the surface after a strand (history only)
     userRemoved[n]  the user removed n from the surface (history only)

   Assumptions:
   - One runner. withLock (src/repo.ts:440) is held across every stage, and a
     racing sync takes the busy path without reading or writing state
     (src/sync.ts:274-275), so no step of one run interleaves with another.
     Each stage is one atomic step; each claude CLI call is one step, and the
     call returning is the wait. Nothing wakes a blocked thread, so this spec
     has no condition-variable wait and no lost wakeup to encode.
   - The CLI loops keep their shipped order: the policy-drop removals first
     (claude.ts:71-79), then for each r.set name the present-check remove and
     the add (82-107). Each call is one step, so the order only decides which
     call spends the shared failure budget.
   - Every execution contains at most FailBudget failed CLI calls and at most
     HoldBudget held runs (capture skipped). Both are finite, so no liveness
     claim covers an environment that fails a call or skips capture forever.
     A held run is what a non-writable pull state, a refused capture or a
     failed lookup produces (src/sync.ts:296,451).
   - A user removal is attributable only while no marker covers the name and
     the policy still gives it: UserRemove needs Desired and ~pending. A
     removal made while a stale marker still covers a present entry is the
     residual gap listed below. A removal of a name the policy no longer gives
     needs no deny rule and is not modelled as a user removal.
   - A user removal is permanent: the model has no hand re-add of an unowned
     absence. Reappear covers claude putting back the entry agentcfg owns.
   - Init starts each name either owned and present as v1 (n in OwnedAtStart)
     or absent and unowned, the two states a device can be in before a sync.
   - A native entry returns on its own (Reappear): claude rewrites
     ~/.claude.json while sessions run, so a hand or session add can put back
     the definition agentcfg owns. It only happens between runs, and only for
     an owned absence that carries a marker.
   - Drop (the user deletes the definition or the rule that gives it) is an
     environment step between runs and is permanent. It is modelled only for a
     name the user has not removed, so GenuineRemovalRecorded can demand a deny
     rule without a "rule still given" qualifier.
   - Fairness: weak fairness on every runner step (sync start, capture, plan,
     each CLI call, persist). The environment steps (StartHeld, Drop,
     Reappear, UserRemove) have no fairness. The hold budget is finite, so
     WF(StartCapture) does not have to claim the environment stops holding.

   Not modelled:
   - a removal made inside the reappearance window, before any run reads the
     surface: the marker still covers the name, so capture skips it (no deny)
     and the retry installs v2 over the absence. Shipped reachable (a stranded
     entry, claude puts it back, the user deletes it again, and the next sync
     is the first to read the surface). No variant of the protocol can tell it
     from agentcfg's own pending add, so it is a gap, not a property violation.
   - capture's give/adopt and conflict paths (capture.ts:213-287), so a foreign
     entry never reaches render and reconcile's collide, hand and stuck
     branches stay unreachable. A present entry is always the owned one.
   - the credential-missing keep path (mcp.ts:355-370): it moves a present
     entry out of a.desired into a.hold and clears that name's marker at
     mcp.ts:560. It needs the entry present, so no owned absence is involved.
   - needs-you rows, journal entries and reported effects (output.ts,
     sync.ts:850-870). A failed call is visible only as the entry staying
     absent or old, which is what the mcp_failed row reports.
   - multiple surfaces and the per-checkout claude:local:<cwd> rows: one
     location is enough for the ownership/marker protocol, and the encoding is
     the same for every location.
*)
EXTENDS Naturals, FiniteSets

\* Names: the server names defined by the policy, e.g. {s1} or {s1, s2}
\* FailBudget: CLI calls that may fail before the environment stops failing
\* HoldBudget: runs that may skip capture (hold = !captured) before a writable
\*   sync does capture
\* OwnedAtStart: names present and owned as v1 in the initial state
CONSTANTS Names, FailBudget, HoldBudget, OwnedAtStart

NoName == "__no-cli-call__"
Values == {"none", "v1", "v2"}
Stages == {"idle", "capture", "plan", "render", "cliRemove", "cliAdd", "persist"}
Policies == {"given", "denied", "dropped"}

VARIABLES pc, cur, todo, removals, removed, hold, holds, native, owned, pending,
          nextOwn, nextPending, heldNames, policy, budget, staleSince,
          reappearedAt, userRemoved

run == <<pc, cur, todo, removals, removed, hold, holds>>
work == <<nextOwn, nextPending, heldNames>>
store == <<native, owned, pending, policy, staleSince, reappearedAt, userRemoved>>
vars == <<run, work, store, budget>>

Init ==
  /\ pc = "idle"
  /\ cur = NoName
  /\ todo = {}
  /\ removals = {}
  /\ removed = {}
  /\ hold = FALSE
  /\ holds = HoldBudget
  /\ budget = FailBudget
  /\ native = [n \in Names |-> IF n \in OwnedAtStart THEN "v1" ELSE "none"]
  /\ owned = native
  /\ pending = [n \in Names |-> FALSE]
  /\ nextOwn = native
  /\ nextPending = [n \in Names |-> FALSE]
  /\ heldNames = {}
  /\ policy = [n \in Names |-> "given"]
  /\ staleSince = [n \in Names |-> FALSE]
  /\ reappearedAt = [n \in Names |-> FALSE]
  /\ userRemoved = [n \in Names |-> FALSE]

\* ---- guards shared by several steps ---------------------------------------
Desired(n) == policy[n] = "given"
Absent(n) == native[n] = "none"
OwnedAbsent(n) == owned[n] # "none" /\ Absent(n)
\* an owned absence agentcfg caused: its remove succeeded and its add failed
MarkedAbsence(n) == OwnedAbsent(n) /\ pending[n]
\* an owned absence nothing marks: the user removed the entry
UnmarkedAbsence(n) == OwnedAbsent(n) /\ pending[n] = FALSE
\* claude put the owned entry back while its marker still stood
StaleMarker(n) == pending[n] /\ ~Absent(n)
\* reconcile's hold branch (mcp.ts:118-120) needs an owned absence
HoldCandidate(n) == hold /\ Desired(n) /\ OwnedAbsent(n)
\* ... and is skipped while the name is in the retry list (pendingAddAt, 118)
Held(n) == HoldCandidate(n) /\ pending[n] = FALSE
\* what reconcile puts in r.set (mcp.ts:121-123)
Queued(n) == Desired(n) /\ native[n] # "v2" /\ ~Held(n) /\
             (Absent(n) \/ native[n] = owned[n])
\* what reconcile puts in r.remove (mcp.ts:132): the policy dropped it
Removable(n) == ~Desired(n) /\ native[n] # "none" /\ native[n] = owned[n]
\* capture's deny target (capture.ts:290-302): an owned absence the marker does
\* not cover. The absence test and the marker test are the two guards.
DenyTarget(n) == Desired(n) /\ owned[n] # "none" /\ Absent(n) /\ pending[n] = FALSE
\* r.own for each name (mcp.ts:111-136), before any CLI outcome
OwnsAfter(n) ==
  IF Desired(n)
  THEN IF Absent(n)
       THEN IF Held(n) THEN owned[n] ELSE "v2"
       ELSE IF native[n] = "v2"
            THEN IF owned[n] = "none" THEN "none" ELSE "v2"
            ELSE IF native[n] = owned[n] THEN "v2" ELSE owned[n]
  ELSE "none"

\* ---- one run --------------------------------------------------------------
\* A writable sync: capture first (sync.ts:427-453), then plan and render.
StartCapture ==
  /\ pc = "idle"
  /\ pc' = "capture"
  /\ hold' = FALSE
  /\ UNCHANGED <<cur, todo, removals, removed, holds, work, store, budget>>

\* A sync whose capture did not run (!captured): hold = TRUE for the whole run.
StartHeld ==
  /\ pc = "idle"
  /\ holds > 0
  /\ pc' = "plan"
  /\ hold' = TRUE
  /\ holds' = holds - 1
  /\ UNCHANGED <<cur, todo, removals, removed, work, store, budget>>

\* capture.ts:288-303. Markers for names back on the surface are dropped, the
\* deny loop tests the pre-prune marker list, and an owned absence without a
\* marker loses its ownership and gains a deny rule.
Capture ==
  /\ pc = "capture"
  /\ pending' = [n \in Names |-> pending[n] /\ Absent(n)]
  /\ policy' = [n \in Names |-> IF DenyTarget(n) THEN "denied" ELSE policy[n]]
  /\ owned' = [n \in Names |-> IF DenyTarget(n) THEN "none" ELSE owned[n]]
  /\ pc' = "plan"
  /\ UNCHANGED <<cur, todo, removals, removed, hold, holds, native, work,
                 staleSince, reappearedAt, userRemoved, budget>>

\* reconcile (mcp.ts:98-139) over the surface, the owned hashes, the desired v2
\* definition and the marker list. nextPending drops the markers of names the
\* apply read sees on the surface (mcp.ts:559), before any CLI call runs.
Plan ==
  /\ pc = "plan"
  /\ todo' = {n \in Names : Queued(n)}
  /\ removals' = {n \in Names : Removable(n)}
  /\ removed' = {}
  /\ nextOwn' = [n \in Names |-> OwnsAfter(n)]
  /\ nextPending' = [n \in Names |-> pending[n] /\ Absent(n)]
  /\ heldNames' = {n \in Names : Held(n)}
  /\ pc' = "render"
  /\ UNCHANGED <<cur, hold, holds, native, owned, pending, policy, staleSince,
                 reappearedAt, userRemoved, budget>>

\* the remove loop for names the policy drops (claude.ts:71-79), run before the
\* set loop. A failure reports the name and keeps its ownership (mcp.ts:552).
RemoveDropped ==
  /\ pc = "render"
  /\ removals # {}
  /\ \E n \in removals :
       /\ removals' = removals \ {n}
       /\ \/ /\ native' = [native EXCEPT ![n] = "none"]
             /\ UNCHANGED <<pc, cur, todo, removed, hold, holds, work, owned,
                            pending, policy, staleSince, reappearedAt,
                            userRemoved, budget>>
          \/ /\ budget > 0
             /\ budget' = budget - 1
             /\ nextOwn' = [nextOwn EXCEPT ![n] = owned[n]]
             /\ UNCHANGED <<pc, cur, todo, removed, hold, holds, nextPending,
                            heldNames, native, owned, pending, policy,
                            staleSince, reappearedAt, userRemoved>>

\* runClaudeMcp's set loop: a present entry is removed before add-json.
Pick ==
  /\ pc = "render"
  /\ removals = {}
  /\ todo # {}
  /\ \E n \in todo :
       /\ \/ native[n] # "none" /\ pc' = "cliRemove" /\ cur' = n
          \/ native[n] = "none" /\ pc' = "cliAdd" /\ cur' = n
       /\ UNCHANGED <<todo, removals, removed, hold, holds, work, store, budget>>

Finish ==
  /\ pc = "render"
  /\ removals = {}
  /\ todo = {}
  /\ pc' = "persist"
  /\ UNCHANGED <<cur, todo, removals, removed, hold, holds, work, store, budget>>

\* claude mcp remove, the pre-add step (claude.ts:84). A failure reports the
\* name as failed, keeps its old ownership and goes on to the next name.
RemoveEntry ==
  /\ pc = "cliRemove"
  /\ native[cur] # "none"
  /\ \/ /\ native' = [native EXCEPT ![cur] = "none"]
        /\ removed' = removed \cup {cur}
        /\ pc' = "cliAdd"
        /\ UNCHANGED <<cur, todo, removals, hold, holds, work, owned, pending,
                       policy, staleSince, reappearedAt, userRemoved, budget>>
     \/ /\ budget > 0
        /\ budget' = budget - 1
        /\ todo' = todo \ {cur}
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = owned[cur]]
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, hold, holds, nextPending, heldNames,
                       native, owned, pending, policy, staleSince,
                       reappearedAt, userRemoved>>

\* claude mcp add-json (claude.ts:95-107). Success records the new hash and
\* clears the marker. A failure keeps the old ownership (keep()) and sets the
\* marker only when this run removed the entry first, or when the plan already
\* kept it for an absent name (mcp.ts:559).
AddEntry ==
  /\ pc = "cliAdd"
  /\ native[cur] = "none"
  /\ \/ /\ native' = [native EXCEPT ![cur] = "v2"]
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = "v2"]
        /\ nextPending' = [nextPending EXCEPT ![cur] = FALSE]
        /\ todo' = todo \ {cur}
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, hold, holds, heldNames, owned,
                       pending, policy, staleSince, reappearedAt, userRemoved,
                       budget>>
     \/ /\ budget > 0
        /\ budget' = budget - 1
        /\ nextOwn' = [nextOwn EXCEPT ![cur] = owned[cur]]
        /\ nextPending' = [nextPending EXCEPT
                              ![cur] = cur \in removed \/ nextPending[cur]]
        /\ todo' = todo \ {cur}
        /\ pc' = "render"
        /\ cur' = NoName
        /\ UNCHANGED <<removals, removed, hold, holds, heldNames, native,
                       owned, pending, policy, staleSince, reappearedAt,
                       userRemoved>>

\* setPendingAdd then setOwned (mcp.ts:561-562): a marker never outlives the
\* rule that wants the entry.
Persist ==
  /\ pc = "persist"
  /\ owned' = nextOwn
  /\ pending' = [n \in Names |-> nextPending[n] /\ Desired(n)]
  /\ staleSince' = [n \in Names |-> FALSE]
  /\ pc' = "idle"
  /\ cur' = NoName
  /\ UNCHANGED <<todo, removals, removed, hold, holds, nextOwn, nextPending,
                 heldNames, native, policy, reappearedAt, userRemoved, budget>>

\* ---- between runs ---------------------------------------------------------
\* the definition or the give rule is gone, so reconcile now removes the entry.
\* Modelled only for a name the user has not removed: a name the user removed
\* needs no drop, and the deny obligation below stays unconditional.
Drop ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ Desired(n) /\ userRemoved[n] = FALSE
       /\ policy' = [policy EXCEPT ![n] = "dropped"]
       /\ UNCHANGED <<run, work, native, owned, pending, staleSince,
                       reappearedAt, userRemoved, budget>>

\* claude puts the owned definition back on the surface by itself
Reappear ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ OwnedAbsent(n) /\ pending[n]
       /\ native' = [native EXCEPT ![n] = owned[n]]
       /\ staleSince' = [staleSince EXCEPT ![n] = TRUE]
       /\ reappearedAt' = [reappearedAt EXCEPT ![n] = TRUE]
       /\ UNCHANGED <<run, work, owned, pending, policy, userRemoved, budget>>

\* the user deletes an entry nothing marks and the policy still gives, so
\* capture has to attribute the absence to the user
UserRemove ==
  /\ pc = "idle"
  /\ \E n \in Names :
       /\ Desired(n) /\ native[n] # "none" /\ pending[n] = FALSE
       /\ native' = [native EXCEPT ![n] = "none"]
       /\ userRemoved' = [userRemoved EXCEPT ![n] = TRUE]
       /\ UNCHANGED <<run, work, owned, pending, policy, staleSince,
                       reappearedAt, budget>>

Next == StartCapture \/ StartHeld \/ Capture \/ Plan \/ RemoveDropped \/ Pick \/
        Finish \/ RemoveEntry \/ AddEntry \/ Persist \/ Drop \/ Reappear \/
        UserRemove

\* Weak fairness on every runner step. The CLI outcome is a branch of the step,
\* not a separate action, so no fairness is claimed on an outcome. StartHeld,
\* Drop, Reappear and UserRemove are environment steps with no fairness: the
\* environment may spend a held run, drop a name, put an entry back or remove
\* one.
Spec == Init /\ [][Next]_vars /\ WF_vars(StartCapture) /\ WF_vars(Capture) /\
        WF_vars(Plan) /\ WF_vars(RemoveDropped) /\ WF_vars(Pick) /\
        WF_vars(Finish) /\ WF_vars(RemoveEntry) /\ WF_vars(AddEntry) /\
        WF_vars(Persist)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ cur \in Names \cup {NoName}
  /\ todo \subseteq Names
  /\ removals \subseteq Names
  /\ removed \subseteq Names
  /\ hold \in BOOLEAN
  /\ holds \in 0..HoldBudget
  /\ native \in [Names -> Values]
  /\ owned \in [Names -> Values]
  /\ pending \in [Names -> BOOLEAN]
  /\ nextOwn \in [Names -> Values]
  /\ nextPending \in [Names -> BOOLEAN]
  /\ heldNames \subseteq Names
  /\ policy \in [Names -> Policies]
  /\ staleSince \in [Names -> BOOLEAN]
  /\ reappearedAt \in [Names -> BOOLEAN]
  /\ userRemoved \in [Names -> BOOLEAN]
  /\ budget \in 0..FailBudget

\* add-json is only called for a name the surface does not define (claude.ts:82).
NoAddOverPresent == pc = "cliAdd" => native[cur] = "none"

\* a deny rule is written only for a name the surface does not define
\* (capture.ts:290-291).
NoDenyWhilePresent == \A n \in Names : policy[n] = "denied" => Absent(n)

\* Every owned absence at the capture read is attributed: our own failed add
\* carries a marker (mcp.ts:559-561), anything else is the user's removal.
AbsenceAttributed ==
  pc = "capture" => \A n \in Names :
    OwnedAbsent(n) => pending[n] \/ userRemoved[n]

\* B2: capture never turns our own failed add into a deny rule
\* (capture.ts:290-302). A deny needs a removal by the user.
PolicyStaysGiven ==
  \A n \in Names : userRemoved[n] = FALSE => policy[n] # "denied"

\* The apply-side marker drop (mcp.ts:559): between runs, a marker only stands
\* over a present entry in the window between the environment putting the
\* entry back and the next run reading the surface.
MarkerClearedOnSight ==
  pc = "idle" => \A n \in Names : staleSince[n] = FALSE /\ pending[n] => Absent(n)

\* reconcile never holds an owned absence that carries a marker
\* (mcp.ts:118-120): a marked absence is retried even when capture was skipped,
\* so it never appears in the plan's held list.
NoMarkedHold ==
  (pc = "render" \/ pc = "persist") =>
    \A n \in Names : n \in heldNames => pending[n] = FALSE

\* A genuine user removal is recorded, not re-added: once the user has removed
\* an entry, agentcfg never installs the wanted definition over it.
NoReAddUserRemoval ==
  \A n \in Names : userRemoved[n] => native[n] # "v2"

\* Reach predicates.
\* the failed add strands an owned entry: absent, owned, marked
PendingMarker == \E n \in Names : MarkedAbsence(n)
\* a held run still queues the marked absence (mcp.ts:118-120)
HeldRetryQueued == pc = "render" /\ hold /\
                   \E n \in Names : pending[n] /\ n \in todo
\* claude put the marked entry back, so the marker now covers a present entry
StaleMarkerSeen == \E n \in Names : StaleMarker(n)
\* a held run keeps an unmarked user absence instead of writing over it
HeldUserAbsence == pc = "plan" /\ hold /\
                   \E n \in Names : userRemoved[n] /\ UnmarkedAbsence(n)
\* the user removed an entry it had earlier put back after a strand
RemovedAfterReappear ==
  \E n \in Names : reappearedAt[n] /\ userRemoved[n] /\ Absent(n)
\* a later capture recorded that removal as a deny rule
DeniedUserRemoval == \E n \in Names : userRemoved[n] /\ policy[n] = "denied"
\* the goal Restored asks for: every name given and installed, no marker left
RestoredGoal == \A n \in Names : Desired(n) /\ native[n] = "v2" /\
                pending[n] = FALSE

\* Every run that takes the lock returns to idle: each CLI call completes.
RunsFinish == (pc # "idle") ~> (pc = "idle")

\* Once failures and held runs are spent, retries install what the policy still
\* gives. A name the policy dropped or denied is exempt.
Restored ==
  (budget = 0 /\ holds = 0 /\ pc = "idle")
  ~> (\A n \in Names : ~Desired(n) \/ native[n] = "v2")

\* A marked absence is retried by the next run whether or not that run captures
\* (mcp.ts:118-120), so its restoration needs no writable sync and no hold
\* budget: once failures stop, no marker survives over an uninstalled name.
MarkedRestored ==
  (budget = 0 /\ pc = "idle" /\ \E n \in Names : MarkedAbsence(n))
  ~> (\A n \in Names : (Desired(n) /\ pending[n]) => native[n] = "v2")

\* A genuine user removal becomes a deny rule (capture.ts:290-302) instead of
\* being retried back onto the surface.
GenuineRemovalRecorded ==
  \A n \in Names : userRemoved[n] ~> policy[n] = "denied"
====
