---- MODULE PolicyPlacement ----
(* Copyright (c) 2026 Michael Denyer
   SPDX-License-Identifier: GPL-3.0-only

   What this models: agentcfg's policy -> native placement renderer, as a state
   machine over repeated syncs. One sync runs at a time. A sync is three steps in
   the order src/sync.ts runs them: user-scope placement, per-checkout placement,
   then the per-checkout hide/override layer. Between syncs the environment (the
   policy and the filesystem) may change. There is no OS thread: what TLC
   explores is the sequence of syncs and the order of the three placement steps
   inside one sync.

   Six properties are checked (see the *.matrix blocks):
     1 Sound        quiescence soundness: after a completed FULL sync, with no
                    pending report and nothing changed since, the set an agent
                    would actually load in a checkout equals the resolved
                    visibility for that (agent, checkout).
     2 Reported     no unenforced silence: any (agent, checkout) whose loaded set
                    differs from its resolved visibility at that point has a
                    recorded needs-you (repA/repC).
     3 NoStaleHide  a per-checkout hide entry survives only while the item is
                    resolved visible at user scope and resolved invisible there,
                    or while git tracks the file, so the layer never writes it.
     4 NoPluginWithoutProvider
                    a plugin-override entry exists only while [external] provides
                    the item (src/render/overrides.ts:174-196, pluginProvider at
                    src/policy/parse.ts:13-21).
     5 PartialSafe  a --here sync never touches user-scope placement and never
                    alters a checkout it was not scoped to (ledger R51).
     6 Converges    after the policy/filesystem stop changing, a fair sequence of
                    full syncs reaches a state where another full sync changes
                    nothing (liveness).
   Plus NoTrackedWrite (a tracked path keeps its presence and is never owned),
   NoStaleOverride (a user-scope "off" or a checkout "on" entry of the
   user-scope fallback survives only for a current reason), NoFalseHand (a
   hand_edited report names only an entry that no longer holds what agentcfg
   wrote), KeepHand (such an entry is left as it is) and FallbackNoLeak (a
   fallback link is never loaded in a checkout whose rules exclude the item).

   Sources followed (current line numbers of this worktree):
     src/policy/resolve.ts:66-101   explain(): grants -> only (all must match) ->
                                    deny; retired skills invisible; per
                                    (item, agent, repo) with repo null = user scope
     src/policy/resolve.ts:105-124  effective(): the visible skill/mcp names plus
                                    usePlugin
     src/render/links.ts:133-171    planLinks: user placement and the demotion
                                    loop (150-171: skipped for an agent with a
                                    skillHide lever; hidden = user-visible items
                                    some checkout excludes, computed only when
                                    scope is "all"; cannot_enforce when the
                                    agent has no project root, with placed[a]
                                    left as userSkills[a])
     src/render/links.ts:226-243    per-checkout placement: sets[a] = repo-visible
                                    items not kept at user scope
     src/render/links.ts:240-252    trackedPaths over desired and owned paths ->
                                    release, held, ownership dropped
     src/render/links.ts:293-295    unlink set: owned, not desired, not held, and
                                    inside a worktree in scope
     src/render/links.ts:411-412    applyLinks release: delete state.links[p]
     src/render/mcp.ts:181-290      planMcp: the same shape for MCP servers
                                    (hideFor at 292-300, demotion at 264-280)
     src/render/mcp.ts:376-394      tracked config -> tracked_config and
                                    cannot_enforce, nothing written
     src/render/mcp.ts:408-424      pi_untrusted, and codex trust-hide clears
                                    a.hide and reports cannot_enforce
     src/render/overrides.ts:90-215  planOverrides: hidden(a) at 124-127 is
                                    user-visible minus repo-visible under the
                                    agent's skill lever (181-186); the plugin
                                    branch (163-179) skips an item with no
                                    provider and reports dependency_missing
     src/render/overrides.ts:201-217  a tracked override file is never written;
                                    the report only fires while entries exist
     src/agents/registry.ts:1-80    AgentDef: skillRoots user/project, mcp
                                    user/project, hideRepoCopy, skillHide, mcpHide
     src/agents/claude.ts:9-21      skillHide = skillOverrides; pluginOverride =
                                    skillOverrides; no mcpHide (MCP demotes);
                                    requiresProjectTrust false
     src/agents/pi.ts:9-31          no skillHide (skill demotes); mcpHide =
                                    pi-mcp-disabled; requiresProjectTrust true
     src/agents/codex.ts:11-28      no skillHide (skill demotes); mcpHide =
                                    codex-mcp-enabled; its own trust gate
     src/sync.ts:253-266            hereFilter: a --here sync filters actions to
                                    its own checkout
     src/sync.ts:505-600            stage order: links, then overrides, then mcp
    src/render/links.ts:351-404    skill folders: a link goes into a folder
                                    several agents read only while every reader
                                    resolves the item there; otherwise into a
                                    folder only the agent reads, else (an agent
                                    with a skill lever whose user settings can
                                    be written, userLeverBlock at 103-120) into
                                    its user-scope folder (the fallback), else
                                    no_agent_root
     src/render/links.ts:701-705    applyLinks records each fallback link
                                    (fallbackLinks)
     src/render/overrides.ts:126-142  planUserOverrides: "off" in the user
                                    settings for every recorded fallback link
                                    (soloAtUser)
     src/render/overrides.ts:187-191,232-235  "on" in a checkout's settings for
                                    each of those items the checkout resolves
     src/render/overrides.ts:371-410  editJson writes each entry's value. An
                                    owned entry that still holds the value
                                    agentcfg wrote (the "on" ones are recorded
                                    by onKey) is rewritten, including from "off"
                                    to "on" and back; any other owned entry is a
                                    hand edit, left and reported (hand_edited).
                                    Claude merges skillOverrides per name, the
                                    checkout value over the user value, and an
                                    "off" hides every copy of the name
     src/sync.ts:587-603            the user-scope overrides run after links and
                                    before the per-checkout overrides
   Ledger: .claude/plans/2026-11-01-agentcfg-ledger.md R50 (verified levers, else
   full-sync demotion, else cannot_enforce) and R51 (a partial sync never demotes).

   Assumptions:
   - One sync at a time (the repo lock is another workstream), so there is no
     interleaving between a sync and another sync, or a sync and an edit.
   - Resolved visibility is an input: visUser is "visible at user scope (repo
     null)" and hiddenHere is "a repo-scoped rule excludes this item there".
     Both are derived outside the model by explain(); the model only consumes
     them, and Edit flips them one element at a time to stand for a policy edit.
   - Items are homogeneous per run. A run's items are all skills or all MCP
     servers, because Lever/Slot/NeedsTrust/TrustHide come from the registry and
     differ per kind (skills: claude has the lever, pi and codex demote; MCP: pi
     and codex have the lever, claude demotes). The renderer decides per kind,
     independently, so a per-kind run stands for a policy holding both kinds.
   - A repo-scoped grant (granted) makes an item visible in one checkout for one
     agent without making it visible at user scope; `give` to a repo and `only`
     to a repo both resolve this way. It is placed per checkout, with no hide or
     demotion decision, unless the folder it would go into is shared.
   - Skill folders are reduced to reader sets. Family is the agents that read
     one shared project folder in every checkout (.agents/skills: codex, pi);
     SharedCo is the checkouts where every Slot agent reads it (a tracked
     .claude/skills symlink to .agents/skills). Specific is the agents with a
     project folder only they read (pi's .pi/skills), and Solo the agents whose
     fallback is a user-scope folder only they read plus a settings lever that
     merges per name from user to checkout scope (claude). A link written into
     the shared folder is loaded by every reader; the guard that writes it only
     when every reader resolves the item there is what makes the per-agent
     cLink abstraction exact, and lean/Model/PolicyResolution.lean proves it.
     With Family, SharedCo, Specific and Solo empty the model is the one-folder
     model of earlier revisions.
   - "Native visibility" is a set abstraction over a symlink and a config key,
     not file bytes. A path is present or absent, and present paths are ours
     unless released.
   - Only agentcfg's own paths are modelled: a path is present because agentcfg
     wrote it. Foreign files, collisions and unowned links (links.ts:157-163,
     431-448) are omitted, as are library misses, credential reads, definition
     conflicts, exclude-file writes, Claude CLI writes and connector syncs.
   - An agent loads a checkout's project resources only when the folder is
     trusted (registry.ts:73-77), so Loaded subtracts checkout placement for
     NeedsTrust agents in an untrusted folder, and the hide layer of a TrustHide
     agent cannot write an entry there, though it still clears one
     (mcp.ts:408-424; overrides.ts:181-217).
   - git may start tracking a checkout path or a checkout's hide file at any
     time; a tracked path is never created, unlinked or rewritten, and its
     ownership is released (links.ts:240-252), and a tracked hide file is never
     written (overrides.ts:201-217, mcp.ts:376-394).
   - The stale set of a tracked hide file is computed from the file's contents
     (HideDiff), as the renderer does. wOff and wOn are the stored record of
     the entries agentcfg wrote "off" and "on" (state.json). A hand edit
     (HandEdits) changes an owned entry's value in the file; agentcfg's
     guarantees then exclude that name in that checkout (HandAt), because the
     value is the user's. A hand edit of a tracked file followed by a stale
     record in state, the defect that kept reporting an entry already gone,
     cannot be expressed here; tests/render/hidden.test.ts covers it.
   - The user settings file may stop being writable (UserBlock: tracked by git,
     or not valid JSON). The fallback then is not chosen and the item is
     reported as no_agent_root; a stale user "off" it cannot clear is reported.
   - Sources (catalog skills) are not modelled, so the visibility the link
     planner computes and the user-scope visibility are one set here. The code
     records the fallback links instead of inferring them from that visibility.
   - Reports are abstracted to two sets of pairs: repA for a report with no
     checkout (cannot_enforce for a demotion with no per-checkout destination),
     repC for a report naming a checkout (tracked_config, tracked_path,
     pi_untrusted, cannot_enforce for a hide, dependency_missing). A
     tracked_path note is recorded in plan.unchanged, not in needsYou (links.ts:
     240-249); the model counts it as a report because the contract is "nothing
     is silently wrong", not "nothing is silently unexited".
   - reports are per sync: StartSync clears them, as each sync builds its own
     needsYou list.
   - A sync step either completes or does not start. Mid-sync failures
     (render_failed, link_failed, exclude_failed) are not modelled, so the
     properties speak only about completed syncs.

   Q (quiescent) is pc = "idle" and the last completed sync was full and nothing
   has changed since (dirty = FALSE). All of 1-5 are gated on Q, so a partial
   sync or an edit in flight is never mistaken for a finished state.
*)
EXTENDS Naturals, FiniteSets

\* Agents: the active agents the registry renders for, e.g. {a1, a2}
\* Checkouts: the git checkouts a full sync discovers, e.g. {c1, c2}
\* Items: skill or MCP names, one kind per run, e.g. {i1}
\* Lever: agents with a verified per-checkout hide lever for this item kind
\* Slot: agents with a per-checkout destination (project skill root, project MCP file)
\* NeedsTrust: agents that load no project resources from an untrusted folder
\* TrustHide: agents whose hide lever is refused in an untrusted folder
\* PluginAgents: agents with a pluginOverride file
\* PluginItems: items a use_plugin rule prefers the plugin copy of
\* StartVisible: items resolved visible at user scope in the initial policy
\* StartDenied: checkouts that exclude every item for every agent initially
\* StartProvided: items an [external] plugin entry provides initially
\* Changes: how many times the policy/filesystem may change
\* HereSyncs: whether this device ever runs a --here sync as well as a full one
\* Family: agents that read the one shared project skill folder in every checkout
\* SharedCo: checkouts where every Slot agent reads that shared folder
\* Specific: agents with a project skill folder only they read
\* Solo: agents that fall back to a user-scope folder only they read (subset of Lever)
\* GrantCo, GrantAgents: the initial repo-scoped grants, GrantCo x GrantAgents x Items
\* Grants: whether a policy edit may add or remove a repo-scoped grant
\* HandEdits: whether the user may change an entry agentcfg wrote in a checkout's hide file
\* UserBlock: whether the Solo agents' user settings file may stop being writable
CONSTANTS Agents, Checkouts, Items, Lever, Slot, NeedsTrust, TrustHide,
          PluginAgents, PluginItems, StartVisible, StartDenied,
          StartProvided, Changes, HereSyncs,
          Family, SharedCo, Specific, Solo, GrantCo, GrantAgents, Grants,
          HandEdits, UserBlock

NoCo == "none"
Phases == {"idle", "links", "repo", "uoff", "hide"}
Modes == {"none", "full", "here"}

VARIABLES pc, mode, at, repA, repC, repH, nb,
          uLink, cLink, cRel, hide, ov, uOff, on, wOff, wOn, uFb,
          visUser, hiddenHere, granted, provided, tracked, untrusted, blocked, uBlocked, changes, dirty,
          handed

runv == <<pc, mode, at, repA, repC, repH, nb>>      \* the running sync and its reports
\* what is on disk in each scope, and the record of it in state.json
native == <<uLink, cLink, cRel, hide, ov, uOff, on, wOff, wOn, uFb>>
policy == <<visUser, hiddenHere, granted, provided, tracked, untrusted, blocked, uBlocked>>   \* the environment
\* handed is a history variable, not state the renderer keeps: the checkout entries the user last changed by hand.
vars == <<runv, native, policy, changes, dirty, handed>>

NbOf(n) == <<n.uLink, n.cLink, n.cRel, n.hide, n.ov, n.uOff, n.on, n.wOff, n.wOn, n.uFb>>
Snap == [uLink |-> uLink, cLink |-> cLink, cRel |-> cRel, hide |-> hide, ov |-> ov, uOff |-> uOff, on |-> on,
         wOff |-> wOff, wOn |-> wOn, uFb |-> uFb]

\* Projections of a tuple set onto one agent, one (checkout, agent) pair, or the
\* pairs a partial sync was not scoped to.
UAt(a, s) == {i \in Items : <<a, i>> \in s}
At(co, a, s) == {i \in Items : <<co, a, i>> \in s}
Others(s) == {x \in s : x[1] # at}

\* ---- resolved visibility (resolve.ts:66-101) ------------------------------
UserVisible(a) == UAt(a, visUser)
Excluded(co, a) == At(co, a, hiddenHere)
Granted(co, a) == At(co, a, granted)
RepoVisible(co, a) == (UserVisible(a) \cup Granted(co, a)) \ Excluded(co, a)

\* The checkouts this sync plans (links.ts:155, sync.ts:506).
Scope == IF mode = "full" THEN Checkouts ELSE IF mode = "here" THEN {at} ELSE {}

\* ---- placement decisions (links.ts:150-171, mcp.ts:264-280) ---------------
\* Demotion: an agent without a hide lever loses its user-scope placement for an
\* item some checkout excludes. Demotion is a user-scope change, so only a full
\* sync computes it (R51); a --here sync plans one checkout and demotes nothing.
SomeExcludes(a) == {i \in UserVisible(a) : \E co \in Checkouts : i \in Excluded(co, a)}
Demoted(a) == IF a \in Lever \/ mode # "full" THEN {} ELSE SomeExcludes(a)
\* cannot_enforce: an agent that must demote and has no per-checkout destination
\* keeps its user placement (the `continue` leaves placed[a] as userSkills[a]).
Unenforceable(a) == Demoted(a) # {} /\ a \notin Slot
Placed(a) == IF Unenforceable(a) THEN UserVisible(a) ELSE UserVisible(a) \ Demoted(a)
\* Per-checkout placement: repo-visible items not kept at user scope.
WantCo(co, a) == RepoVisible(co, a) \ Placed(a)

\* ---- skill folders (links.ts:330-370) ------------------------------------
\* The readers of the folder an agent's checkout links go into.
SharedRd(co) == (Family \cup (IF co \in SharedCo THEN Slot ELSE {})) \cap Slot
ReadersOf(co, a) == IF a \in SharedRd(co) THEN SharedRd(co) ELSE {a}
\* links.ts:346-357: the folder takes the link when every reader resolves the item here (a reader that
\* already links it at user scope resolves it here too, because sets[] holds only the items not kept there).
FolderOK(co, a, i) == \A b \in ReadersOf(co, a) : i \in RepoVisible(co, b)
\* Checkout placement: the shared folder when the readers agree, else a folder only the agent reads.
CoDest(co, a) == {i \in WantCo(co, a) : FolderOK(co, a, i) \/ a \in Specific}
\* links.ts:393-398: the user-scope fallback for an agent with a skill lever whose user settings can be written.
SoloAt(co, a) == IF a \in Solo /\ ~uBlocked THEN WantCo(co, a) \ CoDest(co, a) ELSE {}
\* links.ts:399-404: no folder at all, reported as no_agent_root.
NoRoot(co, a) == WantCo(co, a) \ (CoDest(co, a) \cup SoloAt(co, a))
SoloWant(a) == UNION {SoloAt(co, a) : co \in Scope}

\* ---- tracked paths (links.ts:240-252) -------------------------------------
TrackedAt(co, a) == At(co, a, tracked)
OwnedAt(co, a) == At(co, a, cLink \ cRel)
HeldAt(co, a) == TrackedAt(co, a) \cap OwnedAt(co, a)      \* released, left in place
FrozenNew(co, a) == TrackedAt(co, a) \cap CoDest(co, a)    \* wanted, never created
NoteAt(co, a) == HeldAt(co, a) \cup FrozenNew(co, a)
CoWant(co, a) == CoDest(co, a) \ TrackedAt(co, a)
\* The (agent, checkout) pairs this sync plans.
Pairs == {<<a, co>> : a \in Agents, co \in Checkouts}
InScope == {p \in Pairs : p[2] \in Scope}
\* Every (agent, item) and (checkout, agent, item) path the model knows about.
UPaths == {<<a, i>> : a \in Agents, i \in Items}
Paths == {<<co, a, i>> : co \in Checkouts, a \in Agents, i \in Items}

\* links.ts:293-297. A --here sync plans no user-scope placement, so a link whose item the checkout still
\* resolves visible is kept (links.ts readersSee): unlinking it would make the item vanish there until the
\* next full sync. A full sync does drop it, because the user placement already covers the item.
Unlinked(co, a) ==
  LET base == (OwnedAt(co, a) \ CoDest(co, a)) \ HeldAt(co, a) IN
  IF mode = "full" THEN base ELSE base \ RepoVisible(co, a)
\* Per-checkout placement for one checkout. Placement and the unlink set are
\* inside the checkout loop (links.ts:226-243, 293-295), so a --here sync leaves
\* an out-of-scope checkout exactly as it was.
CoAfter(co, a) ==
  IF co \notin Scope THEN At(co, a, cLink)
  ELSE (At(co, a, cLink) \ Unlinked(co, a)) \cup (CoWant(co, a) \ At(co, a, cLink))
RelAfter(co, a) ==
  IF co \notin Scope THEN At(co, a, cRel)
  ELSE At(co, a, cRel) \cup HeldAt(co, a)

\* ---- per-checkout hide layer (overrides.ts:124-221, mcp.ts:292-340) -------
\* hidden(a): what the agent must not see in this checkout but still gets at user
\* scope. Only an agent with a lever reads it.
HideWant(co, a) == UserVisible(a) \ RepoVisible(co, a)
HideSets(co, a) == IF a \in Lever THEN HideWant(co, a) ELSE {}
OvWant(co, a) == IF a \in PluginAgents THEN PluginItems \cap provided ELSE {}
OvMissing(co, a) == IF a \in PluginAgents THEN PluginItems \ provided ELSE {}
\* Entries a tracked (blocked) file holds that the rules no longer want, or still lacks. The layer cannot
\* write such a file, so any difference is a needs-you (overrides.ts:201-221, mcp.ts:376-398); the stored
\* state would otherwise claim a hide nobody can clear.
\* overrides.ts:187-191: "on" for each recorded fallback link the rules give here.
OnSets(co, a) == IF a \in Solo THEN {i \in UAt(a, uFb) : i \in RepoVisible(co, a)} ELSE {}
HideDiff(co, a) ==
  (At(co, a, hide) \ HideSets(co, a)) \cup (HideSets(co, a) \ At(co, a, hide))
  \cup (At(co, a, ov) \ OvWant(co, a)) \cup (OvWant(co, a) \ At(co, a, ov))
  \cup (At(co, a, on) \ OnSets(co, a)) \cup (OnSets(co, a) \ At(co, a, on))
\* The layer refuses to write at all when git tracks the checkout's hide file
\* (overrides.ts:201-217, mcp.ts:376-394). A lever that needs the folder trusted
\* is refused an entry, but the file is still rewritten, so an entry it can no
\* longer justify is cleared (mcp.ts:421-432 sets a.hide = []).
Rewrites(co) == co \in Scope /\ co \notin blocked
CanHide(co, a) == ~(a \in TrustHide /\ co \in untrusted)
LoadRisk(co, a) == a \in NeedsTrust /\ co \in untrusted

\* editJson (overrides.ts:371-410) entry by entry. One name holds one value in the file: "off", "on" or none.
ValOf(x, offs, ons) == IF x \in offs THEN "off" ELSE IF x \in ons THEN "on" ELSE "none"
Cur(x) == ValOf(x, hide, on)
Wrote(x) == ValOf(x, wOff, wOn)
WantOf(x) == IF x[3] \in (IF CanHide(x[1], x[2]) THEN HideSets(x[1], x[2]) ELSE {}) THEN "off"
             ELSE IF x[3] \in OnSets(x[1], x[2]) THEN "on" ELSE "none"
\* An owned entry that still holds the value agentcfg wrote is agentcfg's to rewrite.
Ours(x) == Wrote(x) # "none" /\ Cur(x) = Wrote(x)
Hand(x) == Wrote(x) # "none" /\ ~Ours(x) /\ WantOf(x) # "none"
NewCur(x) ==
  IF WantOf(x) # "none"
  THEN IF (Cur(x) = "none" /\ ~Hand(x)) \/ Ours(x) THEN WantOf(x) ELSE Cur(x)
  ELSE IF Ours(x) THEN "none" ELSE Cur(x)
NewWrote(x) ==
  IF WantOf(x) = "none" THEN "none"
  ELSE IF Hand(x) THEN Wrote(x)
  ELSE IF Ours(x) \/ Cur(x) = "none" THEN WantOf(x) ELSE "none"
\* Names whose file value is the user's, not agentcfg's: changed or removed by hand.
HandAt(co, a) == At(co, a, handed)
\* The same at the start of the running sync.
CurN(x) == ValOf(x, nb.hide, nb.on)
WroteN(x) == ValOf(x, nb.wOff, nb.wOn)

\* ---- what the agent loads there ------------------------------------------
\* User placement plus checkout placement, minus the hide entries the agent's
\* lever applies, and minus checkout placement it will not load untrusted. The
\* plugin override is net-zero here: it hides the personal copy so the plugin's
\* copy loads instead (overrides.ts:163-179).
\* A Solo agent's settings merge per name: the checkout's "off" (hide) and "on" win over the user's "off",
\* and an "off" hides every copy of the name, the checkout link included.
Off(co, a) == At(co, a, hide) \cup (UAt(a, uOff) \ At(co, a, on))
Loaded(co, a) ==
  LET seen == (UAt(a, uLink) \cup At(co, a, cLink)) \ Off(co, a) IN
  IF LoadRisk(co, a) THEN seen \ At(co, a, cLink) ELSE seen
\* Loaded and resolved differ on a name agentcfg still manages.
Mismatch(co, a) == (Loaded(co, a) \ HandAt(co, a)) # (RepoVisible(co, a) \ HandAt(co, a))

Q == pc = "idle" /\ mode = "full" /\ dirty = FALSE

Init ==
  /\ pc = "idle" /\ mode = "none" /\ at = NoCo
  /\ repA = {} /\ repC = {} /\ repH = {}
  /\ nb = [uLink |-> {}, cLink |-> {}, cRel |-> {}, hide |-> {}, ov |-> {}, uOff |-> {}, on |-> {},
          wOff |-> {}, wOn |-> {}, uFb |-> {}]
  /\ uLink = {} /\ cLink = {} /\ cRel = {} /\ hide = {} /\ ov = {} /\ uOff = {} /\ on = {}
  /\ wOff = {} /\ wOn = {} /\ uFb = {}
  /\ visUser = {<<a, i>> : a \in Agents, i \in StartVisible}
  /\ hiddenHere = {<<co, a, i>> : co \in StartDenied, a \in Agents, i \in Items}
  /\ granted = {<<co, a, i>> : co \in GrantCo, a \in GrantAgents, i \in Items}
  /\ provided = StartProvided
  /\ tracked = {} /\ untrusted = {} /\ blocked = {} /\ uBlocked = FALSE
  /\ changes = Changes /\ dirty = FALSE
  /\ handed = {}

\* ---- the sync -------------------------------------------------------------
\* sync.ts:518 planLinks + applyLinks for user scope, then for each checkout.
StartFull ==
  /\ pc = "idle"
  /\ mode' = "full" /\ at' = NoCo /\ pc' = "links"
  /\ nb' = Snap
  /\ repA' = {} /\ repC' = {} /\ repH' = {}
  /\ UNCHANGED <<native, policy, changes, dirty, handed>>

StartHere(co) ==
  /\ HereSyncs
  /\ pc = "idle" /\ co \in Checkouts
  /\ mode' = "here" /\ at' = co /\ pc' = "links"
  /\ nb' = Snap
  /\ repA' = {} /\ repC' = {} /\ repH' = {}
  /\ UNCHANGED <<native, policy, changes, dirty, handed>>

\* links.ts:150-171 and 226: user placement, plus the fallback links the checkout loop adds at user
\* scope (links.ts:396), recorded as fallback links unless the user placement already has the path
\* (links.ts:701-705). applyLinks applies the whole plan at once, so both land in one step. A --here
\* sync plans neither (R51): the fallback is added only when scope is "all".
PlaceUser ==
  /\ pc = "links"
  /\ pc' = "repo"
  /\ uLink' = IF mode = "full"
              THEN {p \in UPaths : p[2] \in Placed(p[1]) \cup SoloWant(p[1])}
              ELSE uLink
  /\ uFb' = IF mode = "full"
            THEN {p \in UPaths : p[2] \in SoloWant(p[1]) \ Placed(p[1])}
            ELSE uFb
  /\ repA' = repA \cup {a \in Agents : Unenforceable(a)}
  /\ UNCHANGED <<mode, at, repC, repH, nb, cLink, cRel, hide, ov, uOff, on, wOff, wOn, policy, changes, dirty, handed>>

\* links.ts:226-252 + mcp.ts:299-330, 408-420: per-checkout placement, tracked
\* release, trust report.
PlaceRepo ==
  /\ pc = "repo"
  /\ pc' = "uoff"
  /\ cLink' = {x \in Paths : x[3] \in CoAfter(x[1], x[2])}
  /\ cRel' = {x \in Paths : x[3] \in RelAfter(x[1], x[2])}
  /\ repC' = repC
       \cup {p \in InScope : LoadRisk(p[2], p[1]) /\ CoWant(p[2], p[1]) # {}}
       \cup {p \in InScope : NoteAt(p[2], p[1]) # {}}
       \* links.ts:250-262 remembers a released path and reports while the rules exclude the item: the
       \* checkout keeps the tracked copy the full sync left, so silence would be an unenforced exclusion.
       \cup {p \in InScope : At(p[2], p[1], cRel) # {} /\ (At(p[2], p[1], cRel) \ RepoVisible(p[2], p[1])) # {}}
       \* links.ts:362-365: no folder the item can go into for this agent
       \cup {p \in InScope : NoRoot(p[2], p[1]) # {}}
  /\ UNCHANGED <<mode, at, repA, repH, nb, uLink, hide, ov, uOff, on, wOff, wOn, uFb, policy, changes, dirty, handed>>

\* sync.ts:587-603, overrides.ts:126-142: "off" in the user settings for each recorded fallback link. Only a
\* full sync writes user settings (R51). A file that cannot be written keeps its entries, and an entry
\* there is reported (tracked_path, override_failed).
UserOff ==
  /\ pc = "uoff"
  /\ pc' = "hide"
  /\ uOff' = IF mode = "full" /\ ~uBlocked THEN uFb ELSE uOff
  /\ repA' = repA \cup (IF mode = "full" /\ uBlocked THEN {a \in Solo : UAt(a, uOff) \cup UAt(a, uFb) # {}} ELSE {})
  /\ UNCHANGED <<mode, at, repC, repH, nb, uLink, cLink, cRel, hide, ov, on, wOff, wOn, uFb, policy, changes, dirty, handed>>

\* The hide/override layer: overrides.ts:181-217 for skills, mcp.ts:292-330 for
\* MCP. It rewrites the in-scope checkouts' entries from the policy, and writes
\* nothing at all to a checkout whose file git tracks.
Hide ==
  /\ pc = "hide"
  /\ pc' = "idle"
  /\ dirty' = FALSE
  /\ hide' = {x \in Paths : IF Rewrites(x[1]) THEN NewCur(x) = "off" ELSE x \in hide}
  /\ on' = {x \in Paths : IF Rewrites(x[1]) THEN NewCur(x) = "on" ELSE x \in on}
  /\ wOff' = {x \in Paths : IF Rewrites(x[1]) THEN NewWrote(x) = "off" ELSE x \in wOff}
  /\ wOn' = {x \in Paths : IF Rewrites(x[1]) THEN NewWrote(x) = "on" ELSE x \in wOn}
  /\ ov' = {x \in Paths :
                IF Rewrites(x[1]) THEN x[3] \in OvWant(x[1], x[2]) ELSE x \in ov}
  /\ repH' = {x \in Paths : Rewrites(x[1]) /\ Hand(x)}
  \* a name stays the user's until agentcfg owns it again with the value in the file
  /\ handed' = {x \in handed : ~Rewrites(x[1]) \/ NewCur(x) # NewWrote(x)}
  /\ repC' = repC
       \cup {<<x[2], x[1]>> : x \in {y \in Paths : Rewrites(y[1]) /\ Hand(y)}}
       \cup {p \in InScope :
              \/ (p[2] \in blocked /\ (HideDiff(p[2], p[1]) \cup OvMissing(p[2], p[1])) # {})
              \/ (p[2] \notin blocked /\ HideSets(p[2], p[1]) # {} /\ ~CanHide(p[2], p[1]))
              \/ (p[2] \notin blocked /\ OvMissing(p[2], p[1]) # {})
              \/ (p[2] \notin blocked /\ LoadRisk(p[2], p[1])
                  /\ (HideSets(p[2], p[1]) \cup OvWant(p[2], p[1]) \cup OvMissing(p[2], p[1])) # {})}
  /\ UNCHANGED <<mode, at, repA, nb, uLink, cLink, cRel, uOff, uFb, policy, changes>>

\* ---- the environment between syncs ---------------------------------------
\* A policy edit, a repo deny, a plugin entry added or removed, a path or a hide
\* file becoming git-tracked, a folder losing trust. No fairness: the model must
\* not assume the user edits anything.
EditVis ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E a \in Agents, i \in Items :
       /\ visUser' = IF <<a, i>> \in visUser THEN visUser \ {<<a, i>>} ELSE visUser \cup {<<a, i>>}
       /\ UNCHANGED <<granted, hiddenHere, provided, tracked, untrusted, blocked, uBlocked>>

EditDeny ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E co \in Checkouts, a \in Agents, i \in Items :
       /\ hiddenHere' = IF <<co, a, i>> \in hiddenHere THEN hiddenHere \ {<<co, a, i>>}
                        ELSE hiddenHere \cup {<<co, a, i>>}
       /\ UNCHANGED <<granted, visUser, provided, tracked, untrusted, blocked, uBlocked>>

EditProvider ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E i \in Items :
       /\ provided' = IF i \in provided THEN provided \ {i} ELSE provided \cup {i}
       /\ UNCHANGED <<granted, visUser, hiddenHere, tracked, untrusted, blocked, uBlocked>>

EditTracked ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E co \in Checkouts, a \in Agents, i \in Items :
       /\ tracked' = IF <<co, a, i>> \in tracked THEN tracked \ {<<co, a, i>>}
                     ELSE tracked \cup {<<co, a, i>>}
       /\ UNCHANGED <<granted, visUser, hiddenHere, provided, untrusted, blocked, uBlocked>>

EditTrust ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E co \in Checkouts :
       /\ untrusted' = IF co \in untrusted THEN untrusted \ {co} ELSE untrusted \cup {co}
       /\ UNCHANGED <<granted, visUser, hiddenHere, provided, tracked, blocked, uBlocked>>

EditBlocked ==
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E co \in Checkouts :
       /\ blocked' = IF co \in blocked THEN blocked \ {co} ELSE blocked \cup {co}
       /\ UNCHANGED <<granted, visUser, hiddenHere, provided, tracked, untrusted, uBlocked>>

EditGrant ==
  /\ Grants
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ \E co \in Checkouts, a \in Agents, i \in Items :
       /\ granted' = IF <<co, a, i>> \in granted THEN granted \ {<<co, a, i>>}
                     ELSE granted \cup {<<co, a, i>>}
       /\ UNCHANGED <<visUser, hiddenHere, provided, tracked, untrusted, blocked, uBlocked>>

\* The user settings file becomes tracked by git or invalid, or is fixed.
EditUserBlocked ==
  /\ UserBlock
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, native, handed>>
  /\ uBlocked' = ~uBlocked
  /\ UNCHANGED <<granted, visUser, hiddenHere, provided, tracked, untrusted, blocked>>

\* The user changes or removes an entry agentcfg wrote in a checkout's hide file. Only a Solo agent's
\* file holds "on"; a list-shaped lever (Pi) can only lose an entry.
EditHand ==
  /\ HandEdits
  /\ pc = "idle"
  /\ changes > 0
  /\ changes' = changes - 1
  /\ dirty' = TRUE
  /\ UNCHANGED <<runv, policy, uLink, cLink, cRel, ov, uOff, wOff, wOn, uFb>>
  /\ \E x \in wOff \cup wOn, v \in {"none", "off", "on"} :
       /\ v # Cur(x)
       /\ v = "on" => x[2] \in Solo
       /\ hide' = IF v = "off" THEN hide \cup {x} ELSE hide \ {x}
       /\ on' = IF v = "on" THEN on \cup {x} ELSE on \ {x}
       /\ handed' = handed \cup {x}

Next == (\/ StartFull
         \/ \E co \in Checkouts : StartHere(co)
         \/ PlaceUser \/ PlaceRepo \/ UserOff \/ Hide
         \/ EditVis \/ EditDeny \/ EditGrant \/ EditProvider \/ EditTracked \/ EditTrust \/ EditBlocked
         \/ EditUserBlocked \/ EditHand)

\* Fairness: syncs keep running (device timers, git hooks). A device runs a FULL
\* sync periodically and not only --here, so StartFull gets strong fairness: a
\* --here loop starves it under weak fairness alone, and that starvation is a
\* choice of the caller, not a bug in the renderer. Every placement step of a
\* started sync also completes. An edit has no fairness.
Spec == Init /\ [][Next]_vars
        /\ SF_vars(StartFull) /\ WF_vars(PlaceUser) /\ WF_vars(PlaceRepo) /\ WF_vars(UserOff) /\ WF_vars(Hide)

\* ---- checks ---------------------------------------------------------------
TypeOK ==
  /\ pc \in Phases
  /\ mode \in Modes
  /\ at \in Checkouts \cup {NoCo}
  /\ repA \subseteq Agents
  /\ repC \subseteq Agents \X Checkouts
  /\ repH \subseteq Checkouts \X Agents \X Items
  /\ mode = "full" => at = NoCo
  /\ mode = "here" => at \in Checkouts
  /\ uLink \subseteq Agents \X Items
  /\ cLink \subseteq Checkouts \X Agents \X Items
  /\ cRel \subseteq cLink
  /\ hide \subseteq Checkouts \X Agents \X Items
  /\ ov \subseteq Checkouts \X Agents \X Items
  /\ uOff \subseteq Agents \X Items
  /\ on \subseteq Checkouts \X Agents \X Items
  /\ hide \cap on = {}
  /\ wOff \subseteq Checkouts \X Agents \X Items
  /\ wOn \subseteq Checkouts \X Agents \X Items
  /\ wOff \cap wOn = {}
  /\ uFb \subseteq uLink
  /\ handed \subseteq Paths
  /\ visUser \subseteq Agents \X Items
  /\ hiddenHere \subseteq Checkouts \X Agents \X Items
  /\ granted \subseteq Checkouts \X Agents \X Items
  /\ provided \subseteq Items
  /\ tracked \subseteq Checkouts \X Agents \X Items
  /\ untrusted \subseteq Checkouts
  /\ blocked \subseteq Checkouts
  /\ uBlocked \in BOOLEAN
  /\ changes \in 0..Changes
  /\ dirty \in BOOLEAN

Matches == \A co \in Checkouts, a \in Agents : ~Mismatch(co, a)

\* 1. Quiescence soundness.
Sound == Q /\ repA = {} /\ repC = {} => Matches

\* 2. No unenforced silence: a mismatch at quiescence is recorded for that pair.
Reported == Q => \A co \in Checkouts, a \in Agents :
  Mismatch(co, a) => a \in repA \/ <<a, co>> \in repC

\* 3. No stale hide: an entry survives only for a current reason, or where the
\* layer cannot write at all.
NoStaleHide == Q => \A co \in Checkouts, a \in Agents, i \in Items :
  <<co, a, i>> \in hide => (a \in Lever /\ i \in HideWant(co, a)) \/ co \in blocked \/ i \in HandAt(co, a)

\* 3b. The fallback's entries: a user "off" names a fallback link the rules do not give at user scope, unless
\* the user settings cannot be written, and a checkout "on" names one the checkout resolves, unless git
\* tracks that checkout's file or the user set the value by hand.
NoStaleOverride == Q =>
  /\ \A a \in Agents, i \in Items :
       <<a, i>> \in uOff => (a \in Solo /\ <<a, i>> \in uLink /\ i \notin UserVisible(a)) \/ uBlocked
  /\ \A co \in Checkouts, a \in Agents, i \in Items :
       <<co, a, i>> \in on => (a \in Solo /\ i \in OnSets(co, a)) \/ co \in blocked \/ i \in HandAt(co, a)

\* 3c. A hand_edited report names only an entry that, when the sync started, no longer held the value
\* agentcfg wrote. An owned "off" the rules now want "on", or the reverse, is agentcfg's to switch.
NoFalseHand == \A x \in repH : CurN(x) # WroteN(x)

\* 3d. An entry the user changed by hand is left as the user set it by the sync that just ended.
KeepHand == pc = "idle" /\ dirty = FALSE => \A x \in Paths :
  (WroteN(x) # "none" /\ CurN(x) # WroteN(x)) => Cur(x) = CurN(x)

\* 3e. A fallback link is never loaded in a checkout whose rules exclude the item, except through a
\* checkout file git tracks or a value the user set by hand there.
FallbackNoLeak == Q => \A co \in Checkouts, a \in Agents, i \in Items :
  (<<a, i>> \in uFb /\ i \notin RepoVisible(co, a) /\ co \notin blocked /\ i \notin HandAt(co, a))
    => i \notin Loaded(co, a)

\* 4. No plugin preference without a provider.
NoPluginWithoutProvider == Q => \A co \in Checkouts, a \in Agents, i \in Items :
  <<co, a, i>> \in ov => i \in provided

\* 5. Partial sync is global-safe (R51), checked before a hand edit changes a file after it.
PartialSafe ==
  pc = "idle" /\ mode = "here" /\ dirty = FALSE =>
    /\ uLink = nb.uLink
    /\ uOff = nb.uOff
    /\ uFb = nb.uFb
    /\ Others(wOff) = Others(nb.wOff)
    /\ Others(wOn) = Others(nb.wOn)
    /\ Others(cLink) = Others(nb.cLink)
    /\ Others(cRel) = Others(nb.cRel)
    /\ Others(hide) = Others(nb.hide)
    /\ Others(ov) = Others(nb.ov)
    /\ Others(on) = Others(nb.on)

\* A tracked path keeps its presence and is never owned: agentcfg never rewrites
\* or removes it, and drops ownership instead (links.ts:236-250, 350-352).
NoTrackedWrite == Q => \A co \in Checkouts, a \in Agents, i \in Items :
  <<co, a, i>> \in tracked =>
    /\ (<<co, a, i>> \in cLink <=> <<co, a, i>> \in nb.cLink)
    /\ (<<co, a, i>> \in cLink => <<co, a, i>> \in cRel)

\* 6. Convergence: once nothing can change any more, a full sync that changes
\* nothing is reached and stays reached. Checked over a sequence of full syncs
\* (HereSyncs = FALSE); the HereSyncs = TRUE run of the same formula shows a
\* --here sync breaking the fixed point.
Settled == Q /\ native = NbOf(nb)
Converges == (changes = 0) ~> Settled

\* ---- reach predicates -----------------------------------------------------
\* A quiescent state that matches, with nothing pending: property 1 non-vacuous.
ReachMatch == Q /\ repA = {} /\ repC = {} /\ Matches
\* A demoted item: no user link, a checkout link.
ReachDemoted == \E co \in Checkouts, a \in Agents, i \in Items :
  <<a, i>> \notin uLink /\ <<co, a, i>> \in cLink
\* A hidden item: the user link kept, a hide entry present.
ReachHidden == \E co \in Checkouts, a \in Agents, i \in Items :
  <<a, i>> \in uLink /\ <<co, a, i>> \in hide
\* An unenforced item with a recorded report: property 2 non-vacuous.
ReachReported == pc = "idle" /\ \E co \in Checkouts, a \in Agents :
  (a \in repA \/ <<a, co>> \in repC) /\ Mismatch(co, a)
\* A partial sync finished: property 5 non-vacuous.
ReachHere == pc = "idle" /\ mode = "here"
\* A tracked path released: ownership dropped, the path left in place.
ReachReleased == \E co \in Checkouts, a \in Agents, i \in Items : <<co, a, i>> \in cRel
\* A mismatch that is recorded, after the released tracked copy the rules exclude: property 2 non-vacuous
\* for the release path (links.ts:250-262).
ReachReportedLate == pc = "idle"
  /\ \E co \in Checkouts, a \in Agents : Mismatch(co, a) /\ (a \in repA \/ <<a, co>> \in repC)
\* The fallback in force and sound: a user link the user settings turn off and a checkout turns back on.
ReachSolo == ReachMatch /\ \E a \in Solo, i \in Items, co \in Checkouts :
  <<a, i>> \in uLink /\ <<a, i>> \in uOff /\ <<co, a, i>> \in on
\* ... where a checkout that has its own link of the item also needs the "on", because "off" hides by name.
ReachSoloMixed == ReachMatch /\ \E a \in Solo, i \in Items, co \in Checkouts :
  <<a, i>> \in uOff /\ <<co, a, i>> \in on /\ <<co, a, i>> \in cLink
\* An item with no folder at all, reported: property 2 non-vacuous for no_agent_root.
ReachNoRoot == pc = "idle" /\ mode = "full" /\ \E co \in Checkouts, a \in Agents :
  NoRoot(co, a) # {} /\ <<a, co>> \in repC
\* An owned entry switched between "off" and "on" by a full sync that ends sound: property 3c non-vacuous.
ReachFlip == ReachMatch /\ \E x \in Paths :
  WroteN(x) # "none" /\ Wrote(x) # "none" /\ WroteN(x) # Wrote(x)
\* A hand edit reported and left: properties 3c and 3d non-vacuous.
ReachHand == pc = "idle" /\ repH # {}
\* The fallback refused because the user settings cannot be written, and reported.
ReachUserBlocked == pc = "idle" /\ mode = "full" /\ uBlocked /\ \E co \in Checkouts, a \in Solo :
  NoRoot(co, a) # {} /\ <<a, co>> \in repC
====
