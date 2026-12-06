---- MODULE ConnectorConvergence ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: one or more devices share an agentcfg policy repo, each
   with its own claude.ai connector inventory from `claude mcp list`. Syncs run
   strictly one at a time. A sync pulls, runs the [external] stage
   (discoverExternal, mergeExternal against the device-local reported set, the
   reported-set update, writeExternal), then commits and pushes agentcfg.toml.

   Two questions:
     1. With stable, different inventories do they converge without perpetual
        commits (the plan's contract)?
     2. May a sync drop a committed connector? Only when the device that
        introduced it no longer lists it: any removal from the previous policy
        must come from a device that introduced that key and whose inventory has
        dropped it.

   The stronger reading, "every connector in ANY device's live inventory is in
   the policy at all times", is NOT the plan's property and this policy cannot
   provide it: device inventories are never shared, so the policy cannot know a
   device's live list between that device's syncs. An authorized withdrawal by
   the introducer can therefore drop a connector another device still lists,
   until that device re-adds it on its next sync. That is the documented
   limitation, not an asserted property: UnionKept is checked only under stable
   inventories, and reach LiveUnionBroken witnesses the limitation under
   change-* runs. Likewise, if two independently recorded introducers could
   remove the same key, shared ownership is outside the plan: a still-reporting
   device re-adds the key, which is one transient extra commit, not a claim that
   commits never move after a withdrawal.

   Sources followed (the integrated C6 work plus commit 8798800, "fix(sync):
   retain connector removal authority only for introducers"):
     src/sync.ts:120-125     canonicalExternal: sorted-key JSON of every entry, so
                             a commit happens exactly when a connector set changes
     src/sync.ts:130-140     CONNECTORS_REPORTED = "external:connectors";
                             reportedConnectors(): the device's reported set from
                             device-local state
     src/sync.ts:143-164     mergeExternal(previous, found, reported): keep every
                             previous key that is not `connector:` or that this
                             device did not report, then `found` overwrites
                             connector keys
     src/sync.ts:454-475     the external stage: read `reported` from state, merge
                             with it, compute nextReported, save it, write and
                             commit only when canonicalExternal differs
     src/sync.ts:461-465     the ownership rule:
                               before == now                 -> keep `reported`
                               otherwise -> (reported & now) | (now - before)
                             where before/now are connectorKeys(previous/found).
                             Only keys absent from the previous policy are newly
                             claimed, so observing another device's key does not
                             claim it; the identity case keeps ownership through a
                             failed query (found copies `previous`, external.ts:
                             160-162)
     src/sync.ts:274         withLock: one sync at a time
     src/sync.ts:322         pull stage, before the policy is read
     src/sync.ts:346-352     the policy is read after the pull
     src/sync.ts:794-820     commitStage: commits agentcfg.toml when a path is
                             dirty or a commit is ahead, then pushes
     src/repo.ts:82-104      pull: fetch, then ff-only merge
     src/external.ts:143-150 parseConnectors: one name per `claude.ai <name>:`
     src/external.ts:152-170 connectors(): a successful `claude mcp list` yields
                             exactly the device's own connectors; a non-zero exit
                             or a thrown error copies the previous connector
                             entries into `found` (160-162)
     src/policy/edit.ts:309-343  writeExternal rewrites [external], sorted by key
     src/state.ts:14-36      device-local owned.json under configDir(); no state is
                             shared through git
     src/policy/types.ts:41-47   External: owner, agents, scope, provides, control

   Entry identity: a connector entry is fully determined by its name, because
   owner, agents (["claude"]), scope ("everywhere"), provides
   (["mcp:claude.ai <name>"]) and control are constants of that name
   (external.ts:164-169). The model tracks connector names, not serialized
   entries; canonicalExternal compares entry by entry, which is equality of
   these name sets.

   Variables:
     pc, who, lastQuery, justChanged
                          the running sync (one at a time) and the outcome of its
                          `claude mcp list` call
     ownBefore            ghost: the syncing device's reported set when the sync
                          started, so a failed query can be shown to keep it
     seen                 connector names in each device's working copy of
                          agentcfg.toml after its pull
     inv                  connector names each device's `claude mcp list` reports
     rep                  each device's reported set: state.keys[
                          "external:connectors"] as a name set. Rep is both the
                          merge's removal list (sync.ts:146-152) and the record of
                          what the device introduced (sync.ts:461-465)
     intro                ghost: the connector names each device's commits added to
                          the shared branch. Recorded at Commit from
                          seen[who] - shared, i.e. from what the policy actually
                          gained, so "a claim is an introduction" is a cross-check of
                          two independent update sites rather than a restatement
     fail, change         per-device budgets for failed queries and for inventory
                          changes (see Assumptions)
     shared               connector names committed on the shared branch
     everSeen             ghost: every connector set that has been committed

   Assumptions:
   - One sync at a time. withLock covers every stage and a racing sync returns
     sync_busy without reading state (src/sync.ts:274), so no step of one sync
     interleaves with another. Git internals are not modelled: every pull is a
     completed ff-only merge and every push succeeds, so each commit is on the
     shared branch before the next sync starts. Push failure, dirty, diverged and
     offline clones (src/sync.ts:322-343) are outside the model.
   - A device's inventory only changes between its syncs (InventoryChange needs
     pc = "idle"). `claude mcp list` answers atomically inside the external
     stage, so an account change during a sync would be indistinguishable from
     one just before it. inv is always a subset of Cap(d), the connectors that
     device's claude.ai account can report; Has bounds that universe.
   - `change[d]` bounds how many times a device's inventory may change. change = 0
     for every device models the constant inventories of the original contract;
     change > 0 lets a device's account gain or lose a connector, the legitimate
     removal the plan allows for the introducer. A change is an environment step
     and is never fair, so the model also covers runs that stop changing.
   - Non-connector [external] entries (plugin:, repo-skills:, repo-mcp:) are
     identical on every device and never enter the merge's connector decision, so
     they are not modelled. They also never make canonicalExternal differ.
     Merge side effects on those entries (scope ranking, agents/provides union at
     sync.ts:154-162) cannot change a connector set.
   - The only edit a sync makes is the [external] rewrite. Intake, capture,
     .gitignore, ownership-of-edits state and render are abstracted away, so a
     commit happens exactly when the connector set changes. A reported-set update
     alone writes no policy and commits nothing.
   - init: every clone has the committed policy, every device its whole account
     inventory (inv = Cap), an empty reported set and introducer history, and its
     budgets. A device's owned.json starts empty, as on a fresh install, so a
     connector already in CommittedAtStart has no recorded introducer and no
     device may withdraw it. In production owned.json carries the introducer's
     claim across restarts (src/state.ts:14-36); the runs whose removal matters
     start from an empty policy so the claim is introduced inside the run.

   Fairness: device timers and git hooks keep every device syncing, modelled as
   strong fairness on StartSync(d) for each d: at an idle point each StartSync(d)
   is enabled, so SF forces every device to run infinitely often, which the
   convergence properties need. WF on Pull, External and Commit finishes each
   started sync. InventoryChange has no fairness: it stands for a user editing
   their claude.ai account, which the model must not assume happens, and its
   budget makes the environment eventually constant, which is what lets
   CommitsStop hold alongside legitimate changes.
*)
EXTENDS Naturals, FiniteSets

\* Devices: the syncing devices, e.g. {d1, d2}
\* Connectors: the connector-name universe, e.g. {c1, c2}
\* Has: the connector each device's account can report, e.g. {{d1,c1},{d2,c2}}
\*      (one two-element set per {device, connector} pair)
\* CommittedAtStart: connector names already in the policy when the model starts
\* QueryBudget: failed `claude mcp list` calls each device may have
\* Changes: inventory changes each device's account may make
CONSTANTS Devices, Connectors, Has, CommittedAtStart, QueryBudget, Changes

NoDevice == "no-device"
Stages == {"idle", "pull", "external", "commit"}
Queries == {"none", "ok", "failed"}

VARIABLES pc, who, lastQuery, justChanged, ownBefore, seen, fail, inv, rep, intro, change, shared, everSeen

runv == <<pc, who, lastQuery, justChanged, ownBefore>>      \* the sync in progress
local == <<seen, fail, inv, rep, intro, change>>            \* what each device holds
public == <<shared, everSeen>>                              \* the shared branch and its history
vars == <<runv, local, public>>

\* What this device's claude.ai account can report. Has holds one two-element
\* set per {device, connector} pair.
Cap(d) == {c \in Connectors : {d, c} \in Has}

\* mergeExternal's connector-key result (src/sync.ts:143-164): a previous
\* connector entry is dropped only when this device reported it, then every entry
\* of `found` wins.
Merged(policy, found, reported) == (policy \ reported) \cup found

\* The reported set after one update (src/sync.ts:461-465). `previous` and
\* `found` are connector key sets, so the guard is the JSON list equality of the
\* sorted key arrays. On a failed query found copies previous (external.ts:160-
\* 162), so the guard branch keeps the reported set. Otherwise a device keeps
\* claims on keys it still finds and newly claims only keys the previous policy
\* lacked: a key another device added is observed, not claimed.
NextReported(previous, found, reported) ==
  IF previous = found THEN reported
  ELSE (reported \cap found) \cup (found \ previous)

\* One external stage's effect on the working copy and the reported set
\* (src/sync.ts:454-475). `found` is what discoverExternal returns: the device's
\* own inventory on success, the previous entries on failure (external.ts:160-
\* 162). intro is ghost introducer history, so this stage leaves it alone.
ExternalStage(previous, found) ==
  LET merged == Merged(previous, found, rep[who]) IN
  /\ seen' = [seen EXCEPT ![who] = merged]
  /\ rep' = [rep EXCEPT ![who] = NextReported(previous, found, rep[who])]
  /\ UNCHANGED intro

Init ==
  /\ pc = "idle"
  /\ who = NoDevice
  /\ lastQuery = "none"
  /\ justChanged = FALSE
  /\ ownBefore = {}
  /\ seen = [d \in Devices |-> CommittedAtStart]
  /\ fail = [d \in Devices |-> QueryBudget]
  /\ inv = [d \in Devices |-> Cap(d)]
  /\ rep = [d \in Devices |-> {}]
  /\ intro = [d \in Devices |-> {}]
  /\ change = [d \in Devices |-> Changes]
  /\ shared = CommittedAtStart
  /\ everSeen = CommittedAtStart

\* A sync takes the lock and starts with its pull (src/sync.ts:322). It also
\* records the reported set it started with, so a failed query's effect on
\* ownership is visible in a state predicate.
StartSync(d) ==
  /\ pc = "idle"
  /\ who' = d
  /\ pc' = "pull"
  /\ lastQuery' = "none"
  /\ justChanged' = FALSE
  /\ ownBefore' = rep[d]
  /\ UNCHANGED <<seen, fail, inv, rep, intro, change, shared, everSeen>>

\* pull: fetch + ff-only merge, so the working copy becomes the shared branch
\* (src/repo.ts:82-104). The policy is read only after this (src/sync.ts:346-352).
Pull ==
  /\ pc = "pull"
  /\ seen' = [seen EXCEPT ![who] = shared]
  /\ pc' = "external"
  /\ UNCHANGED <<who, lastQuery, justChanged, ownBefore, fail, inv, rep, intro, change, shared, everSeen>>

\* `claude mcp list` succeeded: found is this device's own inventory.
Success ==
  /\ lastQuery' = "ok"
  /\ UNCHANGED fail
  /\ ExternalStage(seen[who], inv[who])

\* `claude mcp list` failed: connectors() copies the previous entries into found
\* (src/external.ts:160-162), so found = previous, the merge writes nothing and
\* the identity branch of NextReported keeps the reported set.
Failure ==
  /\ lastQuery' = "failed"
  /\ fail[who] > 0
  /\ fail' = [fail EXCEPT ![who] = fail[who] - 1]
  /\ ExternalStage(seen[who], seen[who])

External ==
  /\ pc = "external"
  /\ pc' = "commit"
  /\ UNCHANGED <<who, justChanged, ownBefore, inv, change, shared, everSeen>>
  /\ (Success \/ Failure)

\* commitStage: commit agentcfg.toml when it differs from the branch, then push
\* (src/sync.ts:794-820). A commit is a connector-set change (canonicalExternal).
\* intro records the keys this commit actually added to the shared branch.
Commit ==
  /\ pc = "commit"
  /\ pc' = "idle"
  /\ who' = NoDevice
  /\ IF seen[who] = shared
     THEN UNCHANGED <<shared, everSeen, intro>>
     ELSE /\ shared' = seen[who]
          /\ everSeen' = everSeen \cup seen[who]
          /\ intro' = [intro EXCEPT ![who] = intro[who] \cup (seen[who] \ shared)]
  /\ justChanged' = (seen[who] # shared)
  /\ ownBefore' = {}
  /\ UNCHANGED <<seen, fail, inv, rep, change, lastQuery>>

\* The user adds or removes a connector in their claude.ai account between
\* syncs, so the next `claude mcp list` reports a different set.
InventoryChange ==
  /\ pc = "idle"
  /\ \E d \in Devices :
       /\ change[d] > 0
       /\ change' = [change EXCEPT ![d] = change[d] - 1]
       /\ \E c \in Cap(d) :
            \/ /\ c \in inv[d]
               /\ inv' = [inv EXCEPT ![d] = inv[d] \ {c}]
            \/ /\ c \notin inv[d]
               /\ inv' = [inv EXCEPT ![d] = inv[d] \cup {c}]
  /\ UNCHANGED <<pc, who, lastQuery, justChanged, ownBefore, seen, fail, rep, intro, shared, everSeen>>

Next == (\/ \E d \in Devices : StartSync(d)
         \/ Pull \/ External \/ Commit \/ InventoryChange)

Spec == Init /\ [][Next]_vars
        /\ (\A d \in Devices : SF_vars(StartSync(d)))
        /\ WF_vars(Pull) /\ WF_vars(External) /\ WF_vars(Commit)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Stages
  /\ who \in Devices \cup {NoDevice}
  /\ lastQuery \in Queries
  /\ justChanged \in BOOLEAN
  /\ ownBefore \subseteq Connectors
  /\ seen \in [Devices -> SUBSET Connectors]
  /\ fail \in [Devices -> 0..QueryBudget]
  /\ inv \in [Devices -> SUBSET Connectors]
  /\ \A d \in Devices : inv[d] \subseteq Cap(d)
  /\ rep \in [Devices -> SUBSET Connectors]
  /\ intro \in [Devices -> SUBSET Connectors]
  /\ change \in [Devices -> 0..Changes]
  /\ shared \subseteq Connectors
  /\ everSeen \subseteq Connectors

\* A failed query carries the previous connector entries forward, so the canonical
\* comparison at src/sync.ts:470 writes nothing and commits nothing.
NoWriteOnFailure == (pc = "commit" /\ lastQuery = "failed") => seen[who] = shared

\* A failed query leaves the reported set alone: the guard at sync.ts:464 takes the
\* `reported` branch because before == now when found copies previous. Losing
\* ownership here would silently cost the device its later deletion authority.
OnFailureKeepsOwnership == (pc = "commit" /\ lastQuery = "failed") => rep[who] = ownBefore

\* The reported set is per device (src/state.ts:14-36; owned.json sits in
\* configDir(), never in the repo) and only ever holds connector names its own
\* `claude mcp list` produced on success, so a device claims only connectors its
\* own account listed.
Owned == \A d \in Devices : rep[d] \subseteq Cap(d)

\* The ownership fix (sync.ts:461-465): a claim is an introduction. rep is only
\* ever (rep & found) | (found - previous), and intro records what each commit
\* added to the shared branch, i.e. found - previous of that sync. Merely
\* observing another device's key (a key already in the pulled policy) therefore
\* cannot put it in rep, so the observer never gains deletion authority over it.
\* Guarded to idle because rep advances in the external stage and intro records at
\* commit, in the same sync.
IntroducedOwn == (pc = "idle") => \A d \in Devices : rep[d] \subseteq intro[d]

\* Every claim is also a connector the shared policy holds, so a device never
\* carries authority over a key the branch does not have. This is why the
\* identity guard at sync.ts:464 is defensive: on a failure found = previous, so
\* without the guard the else branch would prune nothing reachable. Checked at
\* idle, where no claim is pending a commit.
ClaimsInPolicy == (pc = "idle") => \A d \in Devices : rep[d] \subseteq shared

\* The plan's removal contract, both halves: a connector that leaves the pulled
\* policy (shared - seen[who]) was claimed by the syncing device, and that device's
\* own inventory no longer lists it (so it cannot be in found). Rep is what
\* mergeExternal removes (sync.ts:151-153); intro ties the claim to an actual
\* introduction. At the commit stage `shared` is still the pulled policy, because
\* Commit is the only step that changes it.
OwnedRemoval == (pc = "commit") =>
  /\ (shared \ seen[who]) \subseteq intro[who]
  /\ (shared \ seen[who]) \cap inv[who] = {}

\* A successful sync records every connector its own inventory reported:
\* mergeExternal lets `found` overwrite (src/sync.ts:154-162).
RecordsOwn == (pc = "commit" /\ lastQuery = "ok") => inv[who] \subseteq seen[who]

\* The union guarantee, under constant inventories only. With Changes = 0 no
\* inventory moves, so no device ever withdraws a connector it introduced, and a
\* connector some device's account reports stays in the policy through every
\* sync, including one on a device that does not report it. This is the plan's
\* stable-inventory requirement. It is deliberately NOT asserted once an account
\* may change: see the header limitation and reach LiveUnionBroken.
UnionKept == pc = "commit" => \A d \in Devices : (inv[d] \cap shared) \subseteq seen[who]

\* With stable inventories a committed connector never leaves the policy: only a
\* device that introduced a connector may drop it, and no inventory moves here.
RecordedStays == everSeen \subseteq shared

\* Convergence. Once every device's current inventory is in the policy, the next
\* successful sync of every device writes nothing: Merged(shared, inv[d], rep[d])
\* = shared exactly when both conjuncts hold.
AllRecorded == \A d \in Devices : inv[d] \subseteq shared
Stable == \A d \in Devices : inv[d] \subseteq shared /\ (shared \cap rep[d]) \subseteq inv[d]
Converges == AllRecorded ~> Stable

\* No perpetual commits: only finitely many commits change the connector set.
\* Eventual, not immediate: an authorized withdrawal can be followed by one
\* re-add commit from a device that still lists the connector.
CommitsStop == <>[](justChanged = FALSE)

\* ---- reach predicates -----------------------------------------------------
\* The carry-forward boundary: the commit stage runs after a failed query.
CarriedForward == pc = "commit" /\ lastQuery = "failed"
\* UnionKept's non-vacuity: a commit-stage state whose working copy keeps a
\* committed connector the syncing device does not report.
ForeignKept == pc = "commit" /\ \E c \in Connectors : c \in shared /\ c \notin inv[who] /\ c \in seen[who]
\* IntroducedOwn and OwnedRemoval are not vacuous: some device holds a claim.
IntroducedClaim == \E d \in Devices : rep[d] # {}
\* The introducer withdraws: a connector that was committed during the run has left
\* the policy. That is the deletion authority the plan grants the introducer, and
\* the model reaches it only through a claim introduced in the run (see the init
\* assumption).
RemovalCommitted == \E c \in everSeen : c \notin shared
\* OwnedRemoval's second half: at the removal the device's claim outlives its own
\* inventory, which is what makes "and no longer lists it" bite.
StaleReport == \E d \in Devices : \E c \in rep[d] : c \notin inv[d]
\* The documented limitation, not an asserted property: a state where the
\* introducer withdrew a connector (c not in inv[who], so authorized) while
\* another device's live inventory still reports it, so the policy no longer
\* holds it. The stronger live-union guarantee is false under the plan's contract.
LiveUnionBroken ==
  /\ pc = "commit"
  /\ \E c \in Connectors :
       /\ c \in shared /\ c \notin seen[who] /\ c \notin inv[who]
       /\ \E d \in Devices : d # who /\ c \in inv[d]
====
