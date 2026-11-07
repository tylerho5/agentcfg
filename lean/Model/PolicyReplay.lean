/-
Sequential delta algebra of agentcfg's semantic commit replay.

A rule is `{ verb, items, to }` with an optional explicit `id`. A rule with no explicit `id` is
addressed by `ruleId` = "r-" plus 8 hex digits of sha1 over (verb, sorted items, canonical target),
so editing its items changes its id. `pull` → `rebaseOwnCommits` → `replayOwnCommits` decomposes
each local commit's policy file into `ReplayOp`s and applies them to the remote file, so a local
revocation or addition composes with what the remote already has instead of overwriting it.

Sources this model follows:
- src/repo.ts
  - 119-127 `type ReplayOp`. Of the eight variants the model takes `rule_items` (and the
    `rule`/`unrule` pair the pre-fix decomposition produced).
  - 131-134 `canon`, `ruleKey`, `ruleGroup`: a group is (verb, canonical target).
  - 136-189 `opsBetween`. 141-142 (`itemOps`) is `deltaOf`: an id that is new in `after` is
    added, one that is gone is removed. 143-170 decides between one `rule_items` op (the pairing
    rule, 157-168) and the unpaired `unrule`/`rule` pair (169-170); that decision is `decompose`.
  - 191-214 `applyOp`. 195-207 (`rule_items`, the item set at 204) is `merge`; 193 (`rule`) and
    194 (`unrule`) make the pre-fix fallback `fallbackMerge`. 198-202 locates the op's rule, and
    refuses when several rules share its verb and target.
  - 257-329 `replayOwnCommits`; its per-commit loop (273-295) folds `applyOp` over one commit's
    ops (287-294).
- src/policy/edit.ts
  - 124-135 `canonicalTarget`, `canonical`, `ruleId`: the content-derived id.
  - 239-262 `addRule`, `removeRule`: a rewrite is a removal of the current rule followed by an
    addition of the rewritten one, and `removeRule` throws on an id that is absent.

Assumptions:
- One rule group, that is one verb and one canonical target, holding one item set. `merge` is the
  group's item set after replay; `remote` is the remote file's item set for that group.
- The modelled rule carries no explicit `id`. Its id is content-derived, so the pairing rule
  (src/repo.ts:157-168) is what decides whether an edit replays as `rule_items` or as the lossy
  `unrule`/`rule` pair. A rule with an explicit id is matched by that id and never paired; the
  model does not distinguish the two, because both end in the same item algebra.
- `applyOp` locates the current rule by id first, then by the pre-edit id the op carries (`oldId`,
  the id the remote still holds for an id-less rule), and otherwise by the unique rule with the same
  verb and canonical target (`same.length === 1`, src/repo.ts:199). The model assumes the group
  holds one rule on the remote side, so that lookup succeeds and `merge` applies to the group's
  current items whether the id matched or the fallback found them. When the id does not match and
  more than one rule shares the op's verb and canonical target, production throws
  (src/repo.ts:200-202) and `replayOwnCommits` turns that into a refused replay
  (src/repo.ts:288-292): the device stays parked with a reported conflict and nothing is dropped.
  That branch is outside the model, which covers only the located-rule case.
- Items are unordered and duplicate-free: `applyOp` builds them with `new Set([...])`
  (src/repo.ts:204). Lean core has no `Finset` and this Lake project has no Mathlib, so `ItemSet`
  is a decidable predicate (`Item → Bool`) with union and difference defined in this file.
  `ItemSet.toList` is the item list form, and `no_duplicates` proves that form lists each item
  once.
- Item identity is string equality. Production's `ruleId` hash is not modelled: the model never
  computes an id, it only records that a content-derived id changes when the items change.

Outside the model: explicit-id rules, several rules of one verb and target in one policy (replay
refuses that case, src/repo.ts:200-202 and 288-292, rather than dropping the revocation), a
changed verb or target (`opsBetween` throws, src/repo.ts:149, and replay refuses, 282-286),
`target`/`mcp`/`skill`/`bundle`/`export` ops, the skill library (`libraryAt`) and item-name
validation, parse errors, non-policy files, the order of ops inside a commit, and git mechanics
(merge-base, changed-file preconditions, snapshot, tag backup, reset, commit). TOML formatting and
`Doc`/`readRules` line splicing are out of scope: the model tracks item sets, not file text.
-/

namespace PolicyReplay

/-- A policy item id such as `mcp:one`. Only equality matters. -/
abbrev Item := String

/-- One rule group's items. Production keeps an array and dedups it with `new Set([...])`
(`src/repo.ts:204`), so the model uses a decidable predicate: no order, no duplicates. Lean core
has no `Finset` and this Lake project has no Mathlib, so the two set operations the code uses are
defined here. -/
structure ItemSet where
  mem : Item → Bool

namespace ItemSet

instance : Membership Item ItemSet := ⟨fun s i => s.mem i = true⟩

/-- Set union, the `∪` of `[...new Set([...kept, ...added])]` (`src/repo.ts:204`). -/
def union (s t : ItemSet) : ItemSet := ⟨fun i => s.mem i || t.mem i⟩

/-- Set difference, the `filter (i => !removed.includes i)` of `src/repo.ts:204`. -/
def diff (s t : ItemSet) : ItemSet := ⟨fun i => s.mem i && !t.mem i⟩

/-- Set intersection, used only to decide whether two deltas touch a common item. -/
def inter (s t : ItemSet) : ItemSet := ⟨fun i => s.mem i && t.mem i⟩

/-- An item set from a list of items, used for the concrete vectors. -/
def ofList (l : List Item) : ItemSet := ⟨fun i => l.elem i⟩

/-- The item list form over `all`: production's `items` array (`src/repo.ts:204-206`). -/
def toList (all : List Item) (s : ItemSet) : List Item := all.filter s.mem

instance : Union ItemSet := ⟨union⟩

instance : SDiff ItemSet := ⟨diff⟩

instance : Inter ItemSet := ⟨inter⟩

instance : EmptyCollection ItemSet := ⟨⟨fun _ => false⟩⟩

theorem mem_union {s t : ItemSet} {i : Item} : i ∈ (s ∪ t) ↔ i ∈ s ∨ i ∈ t := by
  show (s ∪ t).mem i = true ↔ s.mem i = true ∨ t.mem i = true
  rw [show (s ∪ t).mem i = (s.mem i || t.mem i) from rfl, Bool.or_eq_true]

theorem mem_diff {s t : ItemSet} {i : Item} : i ∈ (s \ t) ↔ i ∈ s ∧ i ∉ t := by
  show (s \ t).mem i = true ↔ s.mem i = true ∧ ¬(t.mem i = true)
  rw [show (s \ t).mem i = (s.mem i && !t.mem i) from rfl, Bool.and_eq_true]
  simp

@[simp] theorem not_mem_empty (i : Item) : i ∉ (∅ : ItemSet) := by
  show ¬((∅ : ItemSet).mem i = true)
  rw [show (∅ : ItemSet).mem i = false from rfl]
  simp

theorem ext {s t : ItemSet} (h : ∀ i, i ∈ s ↔ i ∈ t) : s = t := by
  obtain ⟨m⟩ := s
  obtain ⟨t⟩ := t
  have hm : m = t := by
    funext i
    have hi := h i
    simp only [Membership.mem] at hi
    cases hm : m i <;> cases ht : t i <;> simp_all
  rw [hm]

end ItemSet

/-- `ReplayOp`'s `rule_items` payload (`src/repo.ts:122`, built at `src/repo.ts:141-142`). -/
structure Delta where
  removed : ItemSet
  added : ItemSet

/-- The items a delta touches; an item outside it is unaffected by the delta. -/
def Delta.touch (d : Delta) : ItemSet := d.removed ∪ d.added

/-- The `rule_items` case of `applyOp` (`src/repo.ts:195-207`):
`items = [...new Set([...current.items.filter (i => !removed.includes i), ...added])]`
(src/repo.ts:204). The case has already located the current rule, by id or as the only rule of
its verb and target (src/repo.ts:199); an ambiguous group is refused before this point
(src/repo.ts:200-202). -/
def merge (remote : ItemSet) (d : Delta) : ItemSet := (remote \ d.removed) ∪ d.added

theorem revocation_is_kept (remote : ItemSet) (d : Delta) (i : Item)
    (hremoved : i ∈ d.removed) (hadded : i ∉ d.added) : i ∉ merge remote d := by
  simp only [merge, ItemSet.mem_union, ItemSet.mem_diff]
  simp_all

theorem remote_survives (remote : ItemSet) (d : Delta) (i : Item)
    (hremote : i ∈ remote) (hremoved : i ∉ d.removed) : i ∈ merge remote d := by
  simp only [merge, ItemSet.mem_union, ItemSet.mem_diff]
  simp_all

theorem local_additions_kept (remote : ItemSet) (d : Delta) (i : Item)
    (hadded : i ∈ d.added) : i ∈ merge remote d := by
  simp only [merge, ItemSet.mem_union]
  simp_all

theorem merge_idempotent (remote : ItemSet) (d : Delta) :
    merge (merge remote d) d = merge remote d := by
  apply ItemSet.ext
  intro i
  simp only [merge, ItemSet.mem_union, ItemSet.mem_diff]
  by_cases hr : i ∈ remote <;> by_cases hd : i ∈ d.removed <;> by_cases ha : i ∈ d.added <;> simp [*]

theorem disjoint_deltas_commute (remote : ItemSet) (d₁ d₂ : Delta)
    (hdisjoint : ∀ i, i ∈ d₁.touch → i ∈ d₂.touch → False) :
    merge (merge remote d₁) d₂ = merge (merge remote d₂) d₁ := by
  apply ItemSet.ext
  intro i
  have h := hdisjoint i
  simp only [Delta.touch, ItemSet.mem_union] at h
  simp only [merge, ItemSet.mem_union, ItemSet.mem_diff]
  by_cases h1r : i ∈ d₁.removed <;> by_cases h1a : i ∈ d₁.added <;>
    by_cases h2r : i ∈ d₂.removed <;> by_cases h2a : i ∈ d₂.added <;> simp_all

/-- The item list form of a merged group, which `applyOp` writes back as the rule's items. -/
def mergeList (all : List Item) (remote : ItemSet) (d : Delta) : List Item :=
  (merge remote d).toList all

theorem no_duplicates (all : List Item) (remote : ItemSet) (d : Delta)
    (hall : all.Nodup) : (mergeList all remote d).Nodup := by
  unfold mergeList ItemSet.toList
  exact (List.filter_sublist (p := fun i => (merge remote d).mem i)).nodup hall

/-- The decomposition `opsBetween` produced before the pairing rule: an id-less item edit reads as
`unrule` of the old content-derived id (`src/repo.ts:170`) plus `rule` of the new content
(`src/repo.ts:169`). `applyOp`'s `unrule` removes only a rule whose id is present
(`src/repo.ts:194`), so against a remote whose id changed the removal is a no-op. -/
def unpairedDelta (d : Delta) : Delta := ⟨∅, d.added⟩

/-- The pre-fix replay of one group: the remote keeps its items and the new rule's items are
added (`applyOp`'s `rule` case, `src/repo.ts:193`). -/
def fallbackMerge (remote : ItemSet) (d : Delta) : ItemSet := merge remote (unpairedDelta d)

theorem fallback_refuted (remote : ItemSet) (d : Delta) (i : Item)
    (hremote : i ∈ remote) (hremoved : i ∈ d.removed) (hadded : i ∉ d.added) :
    i ∈ fallbackMerge remote d ∧ i ∉ merge remote d := by
  refine ⟨?_, revocation_is_kept remote d i hremoved hadded⟩
  simp only [fallbackMerge, unpairedDelta, merge, ItemSet.mem_union, ItemSet.mem_diff,
    ItemSet.not_mem_empty]
  simp_all

/-- The pairing rule (`src/repo.ts:157-168`): `opsBetween` emits `rule_items` only when the group
leaves exactly one id-less candidate on each side. Otherwise the edit degrades to the unpaired
`rule`/`unrule` pair. -/
def decompose (beforeCandidates afterCandidates : Nat) (d : Delta) : Delta :=
  if beforeCandidates = 1 ∧ afterCandidates = 1 then d else unpairedDelta d

/-- One commit's replay onto the remote group. -/
def replayGroup (beforeCandidates afterCandidates : Nat) (remote : ItemSet) (d : Delta) : ItemSet :=
  merge remote (decompose beforeCandidates afterCandidates d)

theorem pairing_preserves_revocation (remote : ItemSet) (d : Delta) (i : Item)
    (hremoved : i ∈ d.removed) (hadded : i ∉ d.added) : i ∉ replayGroup 1 1 remote d := by
  simpa [replayGroup, decompose] using revocation_is_kept remote d i hremoved hadded

theorem pairing_required (remote : ItemSet) (d : Delta) (i : Item)
    (beforeCandidates afterCandidates : Nat) (hremote : i ∈ remote) (hadded : i ∉ d.added)
    (hunpaired : beforeCandidates ≠ 1 ∨ afterCandidates ≠ 1) :
    i ∈ replayGroup beforeCandidates afterCandidates remote d := by
  have hsingle : ¬(beforeCandidates = 1 ∧ afterCandidates = 1) := by omega
  have hdecomp : decompose beforeCandidates afterCandidates d = unpairedDelta d := by
    unfold decompose
    rw [ite_eq_right hsingle]
  rw [replayGroup, hdecomp]
  show i ∈ merge remote ⟨∅, d.added⟩
  simp only [merge, ItemSet.mem_union, ItemSet.mem_diff, ItemSet.not_mem_empty]
  simp_all

/-! ## Bounded exhaustive check

Every merge law below holds per item, so the bound enumerates every subset of a three-item
universe as remote, removed and added: 8 × 8 × 8 = 512 inputs. That includes the boundary cases
the code meets in practice: empty remote, empty delta, a delta that touches every item, and a
delta that touches none. `badMerges` and `badCommutes` print the offending inputs and their
`#guard`s fail the build while any exist; `reachChecks` shows the bound reaches the shapes the
laws depend on. -/

/-- The item ids the bounded check quantifies over. -/
def boundItems : List Item := ["one", "two", "three"]

/-- Every subset of `l` as an item set; `2 ^ l.length` entries. -/
def subsets : List Item → List ItemSet
  | [] => [∅]
  | i :: rest =>
    let prev := subsets rest
    prev ++ prev.map fun s => ⟨fun x => (x == i) || s.mem x⟩

def boundSets : List ItemSet := subsets boundItems

def boundDeltas : List Delta :=
  boundSets.flatMap fun removed => boundSets.map fun added => ⟨removed, added⟩

def boundInputs : List (ItemSet × Delta) :=
  boundSets.flatMap fun remote => boundDeltas.map fun d => (remote, d)

/-- Bounded delta pairs that touch no common item. -/
def boundDisjoint : List (Delta × Delta) :=
  boundDeltas.flatMap fun d₁ =>
    boundDeltas.filterMap fun d₂ =>
      if ((d₁.touch ∩ d₂.touch).toList boundItems).isEmpty then some (d₁, d₂) else none

def boundCommutes : List (ItemSet × Delta × Delta) :=
  boundSets.flatMap fun remote => boundDisjoint.map fun (d₁, d₂) => (remote, d₁, d₂)

/-- Inputs where one merge breaks a required law: a revoked item survives, a remote item or a
local addition is lost, the item list form repeats an item, or a second merge changes the result. -/
def badMerges : List (ItemSet × Delta) :=
  boundInputs.filter fun (remote, d) =>
    let m := merge remote d
    let out := m.toList boundItems
    ((d.removed \ d.added).toList boundItems).any m.mem
      || ((remote \ d.removed).toList boundItems).any fun i => !m.mem i
      || (d.added.toList boundItems).any fun i => !m.mem i
      || out.eraseDups.length != out.length
      || out != (merge m d).toList boundItems

/-- Inputs where two deltas that touch no common item do not commute. -/
def badCommutes : List (ItemSet × Delta × Delta) :=
  boundCommutes.filter fun (remote, d₁, d₂) =>
    (merge (merge remote d₁) d₂).toList boundItems != (merge (merge remote d₂) d₁).toList boundItems

#eval badMerges.map fun (remote, d) =>
  (remote.toList boundItems, d.removed.toList boundItems, d.added.toList boundItems)
#guard badMerges.isEmpty
#eval badCommutes.map fun (remote, d₁, d₂) =>
  (remote.toList boundItems, d₁.removed.toList boundItems, d₁.added.toList boundItems,
    d₂.removed.toList boundItems, d₂.added.toList boundItems)
#guard badCommutes.isEmpty

/-- The bound reaches the shapes the laws depend on: all 8 subsets, a revoked remote item, a
remote item the delta leaves alone, an added item the remote lacks, and disjoint delta pairs. -/
def reachChecks : List Bool :=
  [ boundDeltas.length == 64,
    boundInputs.length == 512,
    boundInputs.any fun (remote, d) => ((d.removed \ d.added).toList boundItems).any remote.mem,
    boundInputs.any fun (remote, d) => ((remote \ d.removed).toList boundItems).any remote.mem,
    boundInputs.any fun (remote, d) => (d.added.toList boundItems).any fun i => !remote.mem i,
    !boundDisjoint.isEmpty ]

#guard reachChecks.all id

/-! ## Differential vectors

`deltaOf` is `opsBetween`'s `itemOps` delta (`src/repo.ts:141-142`) for one group: the local
commit went from `before` to `after`, the remote holds `remote`. -/

/-- The items of one rule group, as production reports them (`Rule.items`). -/
def group (l : List Item) : ItemSet := ItemSet.ofList l

/-- `opsBetween`'s `itemOps` delta (`src/repo.ts:141-142`): added = after minus before,
removed = before minus after. -/
def deltaOf (before after : ItemSet) : Delta := ⟨before \ after, after \ before⟩

/-- One differential row: remote items, the local commit's before/after items, the delta
`opsBetween` emits, and the merged items `applyOp` writes. -/
def row (remote before after : List Item) : String :=
  let r := group remote
  let b := group before
  let a := group after
  let d := deltaOf b a
  let fmt := fun (s : ItemSet) => (s.toList boundItems).toString
  s!"remote={fmt r} before={fmt b} after={fmt a} removed={fmt d.removed} added={fmt d.added} merged={fmt (merge r d)}"

/-- The merged item list form of one row. -/
def mergedItems (remote before after : List Item) : List Item :=
  (merge (group remote) (deltaOf (group before) (group after))).toList boundItems

#eval do
  IO.println (row ["one", "two", "three"] ["one", "two"] ["one"])
  IO.println (row ["one"] ["one", "two"] ["two"])
  IO.println (row ["one", "two"] ["one", "two"] ["one"])
  IO.println (row [] ["one", "two"] ["one", "two", "three"])

#guard mergedItems ["one", "two", "three"] ["one", "two"] ["one"] == ["one", "three"]
#guard mergedItems ["one"] ["one", "two"] ["two"] == []
#guard mergedItems ["one", "two"] ["one", "two"] ["one"] == ["one"]
#guard mergedItems [] ["one", "two"] ["one", "two", "three"] == ["three"]

/-- Row (a) under the pre-fix fallback: `two` is revoked by the fixed merge and kept by the
`unrule`/`rule` pair, because the remote rule's content-derived id is the one the local commit
rewrote (`src/repo.ts:169-170`, `src/repo.ts:194`). -/
def fallbackWitness : Bool :=
  (fallbackMerge (group ["one", "two", "three"])
      (deltaOf (group ["one", "two"]) (group ["one"]))).mem "two"
    && !(merge (group ["one", "two", "three"])
      (deltaOf (group ["one", "two"]) (group ["one"]))).mem "two"

#guard fallbackWitness

end PolicyReplay
