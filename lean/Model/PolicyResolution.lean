/-
Model of agentcfg's policy resolution and of its two skill-placement strategies.

Source files and line ranges followed:

- `src/policy/types.ts:1-20` `ItemKind`, `Verb`, `Target`, `Rule`.
- `src/policy/resolve.ts:47-53` `targetMatches`: a target's `agents` list must contain the
  agent, a missing `repos` field means `["*"]`, and `*` matches every repo (including user
  scope, where the repo is `null`).
- `src/policy/resolve.ts:60-90` `explain`: `grants` = give rules naming the item whose target
  matches, `onlys` = every only rule naming the item, `failing` = the only rules that do not
  match, `denies` = deny rules naming the item whose target matches, and
  `visible = grants nonempty && failing empty && denies empty`. `onlys` is *not* filtered by
  matching, so a single non-matching only rule hides the item.
- `src/policy/resolve.ts:80-83` a retired skill returns invisible before that computation.
- `src/render/links.ts:117-232` the two placement strategies: an agent with a per-checkout
  hide lever (`registry[a].skillHide`) keeps its whole user-scope placement and hides the
  excess copy in each checkout; an agent without one is demoted out of user scope for every
  item that at least one discovered checkout resolves invisible, then re-placed per checkout.
  The shared family-root guard is at `links.ts:202-213`.
- `src/render/overrides.ts:105-180` the per-agent hide levers and the plugin preference
  branch, which writes an override only when a plugin entry provides the item.
- `src/policy/parse.ts:13-21` `pluginProvider`.
- `src/render/links.ts:390-404` the user-scope fallback: when the shared family root refuses an
  item and the agent has a skill lever whose user settings can be written, the item is linked into
  the agent's user-scope folder, and `links.ts:701-705` records the link.
  `src/render/overrides.ts:126-142` writes a user-scope "off" for every recorded fallback link,
  `overrides.ts:187-191` a checkout "on" where the checkout resolves it, and
  `overrides.ts:371-410` writes each entry's value. Claude merges `skillOverrides` per name,
  the checkout's value over the user's, and an "off" hides every copy of the name.

Assumptions, i.e. the places where the model is smaller than the code:

1. A `Rule` carries its resolved `Target` inline. `ruleMatches` looks a named target up in
   `p.targets` (`resolve.ts:56`); the model takes that lookup as already done by the caller.
2. Repo patterns are either `*` or one named repo. `repoMatches` (`src/identity.ts:39-49`)
   normalizes and compares a literal pattern, which the model writes as `r == q`; glob
   patterns with `*` inside a name are not modelled.
3. Demotion runs with `scope = "all"`, so it sees every discovered checkout
   (`links.ts:145-155`). The `--here` path, which skips demotion, is not modelled.
4. A demoting agent has a project skill root, so `links.ts:150-157` takes the `placed` branch
   instead of the `cannot_enforce` bail-out, which keeps the whole user placement.
5. `bundle:` and `source:` expansion is modelled in section 11. `undefinedMcp`, externals
   beyond the plugin lever, worktree path collisions and git-tracked files are out of scope. `use_plugin` is kept as a verb because
   `Rule.verb` has it, but it never contributes to `visible` (`resolve.ts:61`).
-/

namespace PolicyResolution

/-! ## 1. The small universe -/

inductive Agent
  | a0
  | a1
  deriving DecidableEq, Repr, BEq

inductive Repo
  | r0
  | r1
  deriving DecidableEq, Repr, BEq

/-- A resolution scope: `user` is the `repo = null` column of `explain`, `repo r` a checkout. -/
inductive Scope
  | user
  | repo (r : Repo)
  deriving DecidableEq, Repr, BEq

inductive Pat
  | star
  | named (r : Repo)
  deriving DecidableEq, Repr, BEq

inductive Item
  | itA
  | itB
  deriving DecidableEq, Repr, BEq

inductive Verb
  | give
  | only
  | deny
  | use_plugin
  deriving DecidableEq, Repr, BEq

/-- `Rule` of `src/policy/types.ts:14-19`, with `items` collapsed to the one item under test
(the only thing `naming` asks of it) and `to` inlined as `agents` + `repos`. -/
structure Rule where
  verb : Verb
  item : Item
  agents : Option (List Agent)
  repos : Option (List Pat)
  deriving DecidableEq, Repr

def allAgents : List Agent := [.a0, .a1]
def allRepos : List Repo := [.r0, .r1]
def allScopes : List Scope := [.user, .repo .r0, .repo .r1]
def allItems : List Item := [.itA, .itB]

/-! ## 2. Resolution, transcribed from `resolve.ts` -/

/-- `repoMatches` (`src/identity.ts:39-49`) for the two patterns of `resolve.ts:49-51`: `*`
matches every scope, and a named repo matches neither user scope (`identity === null`) nor
another repo. -/
def patMatches (p : Pat) (s : Scope) : Bool :=
  match p, s with
  | .star, _ => true
  | .named _, .user => false
  | .named r, .repo q => r == q

/-- `targetMatches` at `src/policy/resolve.ts:47-53`. An empty `agents` or `repos` list
matches nothing, as `[].includes`/`[].some` do in the code. -/
def targetMatches (r : Rule) (a : Agent) (s : Scope) : Bool :=
  (match r.agents with
   | none => true
   | some as => as.contains a) &&
  (match r.repos with
   | none => true
   | some ps => ps.any fun p => patMatches p s)

/-- `grants` nonempty: a give rule naming the item whose target matches (`resolve.ts:64-65`). -/
abbrev HasGive (rules : List Rule) (item : Item) (a : Agent) (s : Scope) : Prop :=
  ∃ r ∈ rules, r.verb = Verb.give ∧ r.item = item ∧ targetMatches r a s = true

/-- `failing` nonempty: an only rule that names the item and does not match. `onlys` holds
every only rule naming the item, matched or not (`resolve.ts:66-67`). -/
abbrev HasFailingOnly (rules : List Rule) (item : Item) (a : Agent) (s : Scope) : Prop :=
  ∃ r ∈ rules, r.verb = Verb.only ∧ r.item = item ∧ targetMatches r a s = false

/-- The `onlys` gate: every only rule naming the item must match, so a single non-matching
one hides the item (`failing` empty, `resolve.ts:85`). -/
def onlysPass (rules : List Rule) (item : Item) (a : Agent) (s : Scope) : Bool :=
  !decide (HasFailingOnly rules item a s)

/-- `denies` nonempty: a deny rule naming the item whose target matches (`resolve.ts:68`). -/
abbrev HasDeny (rules : List Rule) (item : Item) (a : Agent) (s : Scope) : Prop :=
  ∃ r ∈ rules, r.verb = Verb.deny ∧ r.item = item ∧ targetMatches r a s = true

/-- `visible` of `resolve.ts:85`:
`grants.length > 0 && failing.length === 0 && denies.length === 0`. -/
def visible (rules : List Rule) (item : Item) (a : Agent) (s : Scope) : Bool :=
  decide (HasGive rules item a s) && onlysPass rules item a s && !decide (HasDeny rules item a s)

/-! ## 3. Retirement and the resolved sets -/

/-- A set over the model's whole item universe. `Finset` needs Mathlib and the universe has two
items, so a characteristic function is enough. -/
abbrev ItemSet := Item → Bool

def ItemSet.agree (s t : ItemSet) : Bool := allItems.all fun i => s i == t i

structure Policy where
  rules : List Rule
  /-- `lifecycle = "retired"` of `src/policy/types.ts:22-26`. -/
  retired : ItemSet

/-- `explain` as a whole: a retired skill is invisible before the rules are read
(`resolve.ts:80-83`), otherwise `visible` of `resolve.ts:85`. -/
def explain (p : Policy) (item : Item) (a : Agent) (s : Scope) : Bool :=
  if p.retired item then false else visible p.rules item a s

/-- `effective(p, a, repo).skills` (`resolve.ts:96-110`) at one item. -/
def resolved (p : Policy) (a : Agent) (s : Scope) : ItemSet := fun i => explain p i a s

def userResolved (p : Policy) (a : Agent) : ItemSet := resolved p a .user

def repoResolved (p : Policy) (a : Agent) (c : Repo) : ItemSet := resolved p a (.repo c)

/-! ## 4. The two placement strategies -/

/-- `links.ts:145-155`: an agent without a hide lever drops from its user-scope placement every
item that at least one discovered checkout resolves invisible. The code accumulates `hidden`
over every checkout, so the dropped set is `userResolved \ ⋂_c repoResolved c`. -/
def demoted (p : Policy) (a : Agent) (cs : List Repo) : ItemSet :=
  fun i => userResolved p a i && !(cs.all fun c => repoResolved p a c i)

/-- `links.ts:157`: `placed[a] = userSkills[a].filter(s => !hidden.has(s))`. -/
def placed (p : Policy) (a : Agent) (cs : List Repo) : ItemSet :=
  fun i => userResolved p a i && !(demoted p a cs i)

/-- `overrides.ts:139-142`: the per-checkout entries of the `skillHide` lever are the items the
agent sees at user scope and not in this checkout. -/
def hideLever (p : Policy) (a : Agent) (c : Repo) : ItemSet :=
  fun i => userResolved p a i && !(repoResolved p a c i)

/-- Demotion (`links.ts:239-240`): the user placement keeps `placed`, and each checkout links
`repoSkills \ placed`, so the agent's native view in `c` is `placed ∪ (repoResolved c \ placed)`. -/
def nativeDemoted (p : Policy) (a : Agent) (cs : List Repo) (c : Repo) : ItemSet :=
  fun i => placed p a cs i || (repoResolved p a c i && !(placed p a cs i))

/-- The lever strategy (`links.ts:148` keeps the whole user placement, `overrides.ts:139-142`
hides the excess copy per checkout): `(userResolved ∪ repoResolved c) \ hideLever c`. -/
def nativeLever (p : Policy) (a : Agent) (c : Repo) : ItemSet :=
  fun i => (userResolved p a i || repoResolved p a c i) && !(hideLever p a c i)

/-! ## 5. The shared family-root guard (`links.ts:202-213`) -/

/-- The readers of one family root, the per-checkout links placed for them, and the skills each
reader already links at user scope. -/
structure Placement where
  /-- `sets[b]` contains the item: the checkout places it for `b` (`links.ts:238-241`). -/
  sets : Agent → Item → Bool
  /-- `atUser[b]` contains the item: `b` already has it placed at user scope (`links.ts:242`). -/
  atUser : Agent → Item → Bool

/-- Decidable membership on `List Agent`; core has no `Decidable (a ∈ l)` instance. -/
def memAgent : List Agent → Agent → Bool
  | [], _ => false
  | .a0 :: _, .a0 => true
  | .a0 :: bs, .a1 => memAgent bs .a1
  | .a1 :: bs, .a0 => memAgent bs .a0
  | .a1 :: _, .a1 => true

theorem memAgent_eq_true_iff (l : List Agent) (a : Agent) : memAgent l a = true ↔ a ∈ l := by
  induction l with
  | nil => simp [memAgent]
  | cons x xs ih =>
    cases x <;> cases a <;> simp [memAgent, ih]

/-- `decide`-based item equality, used where a proof has to reduce the test. -/
def itemEq (a b : Item) : Bool := decide (a = b)

/-- `seers` of `links.ts:203`: the readers this checkout places the item for. -/
def seers (rd : List Agent) (pl : Placement) (i : Item) : List Agent :=
  rd.filter fun b => pl.sets b i

/-- The two branches of `links.ts:204` and `links.ts:210` that write a link into a family root
read by `rd`: every reader is a seer (`seers.length === rd.length`, and `seers ⊆ rd`, so the
length test is `seers = rd`), or at least one reader is a seer and every other reader already
links the item at user scope. -/
def familyGuard (rd : List Agent) (pl : Placement) (i : Item) : Bool :=
  decide (seers rd pl i = rd) ||
    (!(seers rd pl i).isEmpty &&
      rd.all fun b => memAgent (seers rd pl i) b || pl.atUser b i)

/-! ## 5b. The user-scope fallback (`links.ts:390-404`, `overrides.ts:126-142, 187-191`) -/

/-- `soloAtUser` (`overrides.ts:128-131`): the user-scope "off" entries, the recorded fallback links.
The planner places one only for an item user scope does not give, but the theorem below needs no
such premise: a name user scope gives is turned back on wherever the checkout resolves it. -/
def userOff (_p : Policy) (_a : Agent) (linked : ItemSet) : ItemSet :=
  fun i => linked i

/-- `shown` (`overrides.ts:187-191`): the checkout's "on" entries, those items the checkout resolves. -/
def checkoutOn (p : Policy) (a : Agent) (linked : ItemSet) (c : Repo) : ItemSet :=
  fun i => userOff p a linked i && repoResolved p a c i

/-- The merged override for one name: the checkout's entry ("off" from `hideLever`, "on" from
`checkoutOn`) wins over the user's, so a name is off when the checkout says off, or when the user says
off and the checkout does not say on. -/
def mergedOff (p : Policy) (a : Agent) (linked : ItemSet) (c : Repo) : ItemSet :=
  fun i => hideLever p a c i || (!checkoutOn p a linked c i && userOff p a linked i)

/-- What the lever agent loads in `c`: its whole user placement, the fallback links (`linked`) and the
checkout's own links (`proj`), minus every name the merged override turns off. -/
def nativeFallback (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo) : ItemSet :=
  fun i => (userResolved p a i || linked i || proj i) && !mergedOff p a linked c i

/-! ## 6. The plugin preference branch (`overrides.ts:160-180`) -/

/-- `overrides.ts:172-179`: the override is written only after `pluginProvider` found a plugin
entry, so with no provider nothing is written and the personal copy stays. -/
def pluginOverrideWritten (hasProvider : Bool) : Bool := hasProvider

/-- The agent's native view of one skill once the optional plugin copy is in play: `usePlugin`
hides the personal copy, and the plugin copy is present exactly when a provider exists. -/
def nativeWithPlugin (hasProvider : Bool) (personal : ItemSet) (item : Item) : ItemSet :=
  fun j => (personal j && !(pluginOverrideWritten hasProvider && itemEq j item)) ||
    (hasProvider && itemEq j item)

/-! ## 7. The properties, as the bounded search checks them

These are written with `List.any`/`List.all` where section 2 uses `decide (∃ …)`, so the search
compares two independent transcriptions. -/

/-- `true` when a rule with verb `v`, naming `item`, has `targetMatches = want`. -/
def anyRule (rules : List Rule) (v : Verb) (item : Item) (a : Agent) (s : Scope) (want : Bool) :
    Bool :=
  rules.any fun r => r.verb == v && r.item == item && (targetMatches r a s == want)

/-- Property 1 (`any_give`): a matching give makes the item visible unless a named only rule
fails to match or a matching deny blocks it. -/
def P1 (rules : List Rule) (a : Agent) (s : Scope) : Bool :=
  !(anyRule rules .give .itA a s true && !(anyRule rules .only .itA a s false) &&
      !(anyRule rules .deny .itA a s true)) ||
    visible rules .itA a s

/-- Property 2 (`all_only`): an only rule that names the item and does not match hides it even
when another only rule matches and a give grants it. -/
def P2 (rules : List Rule) (a : Agent) (s : Scope) : Bool :=
  !(anyRule rules .only .itA a s true && anyRule rules .only .itA a s false &&
      anyRule rules .give .itA a s true) ||
    !visible rules .itA a s

/-- Property 3 (`deny_wins`), give half: a matching deny hides the item. -/
def P3 (rules : List Rule) (a : Agent) (s : Scope) : Bool :=
  !(anyRule rules .deny .itA a s true) || !visible rules .itA a s

/-- Property 3 (`retired_invisible`), retirement half: a retired skill is never visible. -/
def P3retired (rules : List Rule) (a : Agent) (s : Scope) : Bool :=
  explain ⟨rules, fun i => itemEq i .itA⟩ .itA a s == false

/-- Properties 4 and 5 (`demoted_keeps_user_visible`, `lever_keeps_user_visible`): every
checkout, under either strategy, resolves the item exactly as its own rules do. -/
def P4 (p : Policy) (a : Agent) (cs : List Repo) : Bool :=
  cs.all fun c => (nativeDemoted p a cs c).agree (repoResolved p a c)

def P5 (p : Policy) (a : Agent) (cs : List Repo) : Bool :=
  cs.all fun c => (nativeLever p a c).agree (repoResolved p a c)

/-- Property 6 (`shared_root_safe`): the family-root guard implies its postcondition. -/
def P6 (rd : List Agent) (pl : Placement) (i : Item) : Bool :=
  !familyGuard rd pl i ||
    rd.all fun b => memAgent (seers rd pl i) b || pl.atUser b i

/-- Property 8 (`fallback_keeps_user_visible`): when the checkout's own links are items it resolves,
and every item it resolves that user scope does not give is linked in the checkout or by the fallback,
the agent loads exactly what the checkout resolves. -/
def P8 (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo) : Bool :=
  !(allItems.all fun i => (!proj i || repoResolved p a c i) &&
      (!(repoResolved p a c i && !userResolved p a i) || proj i || linked i)) ||
    (nativeFallback p a linked proj c).agree (repoResolved p a c)

/-- Property 7 (`no_plugin_no_hide`): without a provider the override is not written and the
native view is the personal copy; with one, the plugin copy is present and the personal copy of
the item is replaced by it, while every other personal item survives. -/
def P7 (hasProvider : Bool) (personal : ItemSet) (item : Item) : Bool :=
  (decide (pluginOverrideWritten false = false)) &&
  (hasProvider || (nativeWithPlugin false personal item).agree personal) &&
  (!hasProvider ||
    (nativeWithPlugin true personal item item &&
      allItems.all fun j =>
        itemEq j item || nativeWithPlugin true personal item j == personal j))

/-! ## 8. The bounded exhaustive search -/

/-- Bit `k` of the mask `m`. -/
def bit (m k : Nat) : Bool := m / 2 ^ k % 2 == 1

/-- Every rule naming `i` over every verb that affects `visible` and every target in the small
universe: `agents` in `{all, [a0], [a1]}` and `repos` in `{missing (= ["*"]), ["*"], [r0], [r1]}`. -/
def rulesFor (i : Item) : List Rule :=
  [Verb.give, Verb.only, Verb.deny].flatMap fun v =>
    [none, some [.a0], some [.a1]].flatMap fun ag =>
      [none, some [.star], some [.named .r0], some [.named .r1]].map fun rp =>
        ⟨v, i, ag, rp⟩

/-- Every rule set of 0 to `k` rules drawn from `rules`, without repetition. -/
def subsetsUpTo (k : Nat) : List Rule → List (List Rule)
  | [] => [[]]
  | x :: xs =>
    subsetsUpTo k xs ++ (if k == 0 then [] else (subsetsUpTo (k - 1) xs).map fun s => x :: s)

/-- The visibility universe: the rules naming `itA`. -/
def visRuleSets (k : Nat) : List (List Rule) := subsetsUpTo k (rulesFor .itA)

/-- Rule sets of at most `k` rules that break properties 1, 2 or 3. -/
def badVisible (k : Nat) : List (List Rule × Agent × Scope) :=
  (visRuleSets k).flatMap fun rs =>
    allAgents.flatMap fun a =>
      allScopes.filterMap fun s =>
        if P1 rs a s && P2 rs a s && P3 rs a s && P3retired rs a s then none else some (rs, a, s)

/-- Rule sets of at most `k` rules, a discovered-checkout list and an agent for which some
checkout's native visibility differs from that checkout's `repoResolved`. -/
def badPlacement (k : Nat) : List (List Rule × List Repo × Agent) :=
  (visRuleSets k).flatMap fun rs =>
    [[.r0], [.r1], [.r0, .r1]].flatMap fun cs =>
      allAgents.filterMap fun a =>
        let p : Policy := ⟨rs, fun _ => false⟩
        if P4 p a cs && P5 p a cs then none else some (rs, cs, a)

/-- The provider flags, personal sets and items that break property 7. -/
def badPlugin : List (Bool × Nat × Item) :=
  [false, true].flatMap fun hasProvider =>
    (List.range 4).flatMap fun m =>
      allItems.filterMap fun item =>
        let personal : ItemSet := fun j => match j with
          | .itA => bit m 0
          | .itB => bit m 1
        if P7 hasProvider personal item then none else some (hasProvider, m, item)

/-- Reader sets and placements that break property 6. `sm`/`um` are 4-bit masks over
`(a0, itA), (a0, itB), (a1, itA), (a1, itB)`. -/
def badFamily : List (List Agent × Nat × Nat × Item) :=
  [[.a0], [.a1], [.a0, .a1], []].flatMap fun rd =>
    (List.range 16).flatMap fun sm =>
      (List.range 16).flatMap fun um =>
        allItems.filterMap fun i =>
          let masks (m : Nat) : Agent → Item → Bool := fun b j =>
            match b, j with
            | .a0, .itA => bit m 0
            | .a0, .itB => bit m 1
            | .a1, .itA => bit m 2
            | .a1, .itB => bit m 3
          let pl : Placement := ⟨masks sm, masks um⟩
          if P6 rd pl i then none else some (rd, sm, um, i)

/-- The item set of a 2-bit mask over `itA, itB`. -/
def maskSet (m : Nat) : ItemSet := fun j => match j with
  | .itA => bit m 0
  | .itB => bit m 1

/-- Rule sets of at most `k` rules, an agent, a checkout and fallback and checkout links that break
property 8. -/
def badFallback (k : Nat) : List (List Rule × Agent × Repo × Nat × Nat) :=
  (visRuleSets k).flatMap fun rs =>
    let p : Policy := ⟨rs, fun _ => false⟩
    allAgents.flatMap fun a => allRepos.flatMap fun c =>
      (List.range 4).flatMap fun lm => (List.range 4).filterMap fun pm =>
        if P8 p a (maskSet lm) (maskSet pm) c then none else some (rs, a, c, lm, pm)

/-- The search reaches the fallback in force: an item a checkout resolves and user scope does not give,
in a checkout with no link of its own, so only the fallback link and the "on" can show it. -/
def reachFallback (k : Nat) : Bool :=
  (visRuleSets k).any fun rs =>
    let p : Policy := ⟨rs, fun _ => false⟩
    allAgents.any fun a => allRepos.any fun c =>
      !(userResolved p a .itA) && repoResolved p a c .itA &&
        nativeFallback p a (maskSet 1) (maskSet 0) c .itA &&
        allRepos.any fun c' => !(repoResolved p a c' .itA) && !(nativeFallback p a (maskSet 1) (maskSet 0) c' .itA)

/-- A non-matching give rule never changes the answer: for every give rule of the universe and
every one-rule set, adding it to the front must leave `visible` alone. -/
def badNonmatchingGive : List (List Rule × Agent × Scope) :=
  (visRuleSets 1).flatMap fun rs =>
    (rulesFor .itA).flatMap fun g =>
      if g.verb != .give then [] else
        allAgents.flatMap fun a =>
          allScopes.filterMap fun s =>
            if targetMatches g a s = false && visible (g :: rs) .itA a s != visible rs .itA a s
            then some (rs, a, s) else none

/-- The search reaches a rule set with an only rule that fails to match … -/
def reachFailingOnly (k : Nat) : Bool :=
  (visRuleSets k).any fun rs =>
    allAgents.any fun a => allScopes.any fun s => anyRule rs .only .itA a s false

/-- … reaches a rule set with a matching deny … -/
def reachMatchingDeny (k : Nat) : Bool :=
  (visRuleSets k).any fun rs =>
    allAgents.any fun a => allScopes.any fun s => anyRule rs .deny .itA a s true

/-- … and reaches a policy and a checkout where the user placement is demoted for the item,
with that checkout resolving the item invisible. -/
def reachDemoted (k : Nat) : Bool :=
  (visRuleSets k).any fun rs =>
    let p : Policy := ⟨rs, fun _ => false⟩
    [[.r0], [.r0, .r1]].any fun cs =>
      allAgents.any fun a => demoted p a cs .itA && !(repoResolved p a .r1 .itA)

#eval badVisible 3
#guard (badVisible 3).isEmpty
#eval badPlacement 3
#guard (badPlacement 3).isEmpty
#eval badPlugin
#guard badPlugin.isEmpty
#eval badFamily
#guard badFamily.isEmpty
#eval badNonmatchingGive
#guard badNonmatchingGive.isEmpty
#guard reachFailingOnly 3 && reachMatchingDeny 3 && reachDemoted 2
#eval badFallback 3
#guard (badFallback 3).isEmpty
#guard reachFallback 2

/-! ## 9. The properties, for every rule set -/

/-- `visible` in the property form of `explain` (`resolve.ts:60-90`). -/
theorem visible_iff (rules : List Rule) (item : Item) (a : Agent) (s : Scope) :
    visible rules item a s = true ↔
      HasGive rules item a s ∧ ¬ HasFailingOnly rules item a s ∧ ¬ HasDeny rules item a s := by
  by_cases hg : HasGive rules item a s <;>
    by_cases hf : HasFailingOnly rules item a s <;>
      by_cases hd : HasDeny rules item a s <;>
        simp [visible, onlysPass, hg, hf, hd]

theorem visible_eq_false_iff (rules : List Rule) (item : Item) (a : Agent) (s : Scope) :
    visible rules item a s = false ↔
      ¬ (HasGive rules item a s ∧ ¬ HasFailingOnly rules item a s ∧ ¬ HasDeny rules item a s) := by
  constructor
  · intro hf h
    have ht : visible rules item a s = true := (visible_iff rules item a s).mpr h
    rw [hf] at ht
    exact Bool.noConfusion ht
  · intro h
    cases hv : visible rules item a s with
    | false => rfl
    | true => exact absurd ((visible_iff rules item a s).mp hv) h

/-- Two `Bool`s are equal when both are `true` under the same conditions. -/
theorem bool_eq_of_iff_true {x y : Bool} (h : (x = true) ↔ (y = true)) : x = y := by
  cases x <;> cases y <;> simp_all

/-- A give rule whose target matches makes the item visible unless an only rule naming the item
fails to match or a matching deny blocks it. -/
theorem any_give (rules : List Rule) (item : Item) (a : Agent) (s : Scope)
    (hg : HasGive rules item a s)
    (honly : ∀ r ∈ rules, r.verb = .only → r.item = item → targetMatches r a s = true)
    (hdeny : ∀ r ∈ rules, r.verb = .deny → r.item = item → targetMatches r a s = false) :
    visible rules item a s = true := by
  rw [visible_iff]
  refine ⟨hg, ?_, ?_⟩
  · rintro ⟨r, hr, hv, hi, hm⟩
    have := honly r hr hv hi
    rw [hm] at this
    exact Bool.noConfusion this
  · rintro ⟨r, hr, hv, hi, hm⟩
    have := hdeny r hr hv hi
    rw [hm] at this
    exact Bool.noConfusion this

/-- A give rule whose target does not match the scope changes nothing. -/
theorem nonmatching_give (rules : List Rule) (g : Rule) (item : Item) (a : Agent) (s : Scope)
    (hverb : g.verb = .give) (hitem : g.item = item) (hm : targetMatches g a s = false) :
    visible (g :: rules) item a s = visible rules item a s := by
  have hgv : HasGive (g :: rules) item a s ↔ HasGive rules item a s := by
    constructor
    · rintro ⟨q, hq, hv, hi, hmt⟩
      rcases List.mem_cons.mp hq with rfl | hq
      · rw [hm] at hmt
        exact Bool.noConfusion hmt
      · exact ⟨q, hq, hv, hi, hmt⟩
    · rintro ⟨q, hq, hv, hi, hmt⟩
      exact ⟨q, List.mem_cons_of_mem g hq, hv, hi, hmt⟩
  have hov : HasFailingOnly (g :: rules) item a s ↔ HasFailingOnly rules item a s := by
    constructor
    · rintro ⟨q, hq, hv, hi, hmt⟩
      rcases List.mem_cons.mp hq with rfl | hq
      · rw [hverb] at hv
        cases hv
      · exact ⟨q, hq, hv, hi, hmt⟩
    · rintro ⟨q, hq, hv, hi, hmt⟩
      exact ⟨q, List.mem_cons_of_mem g hq, hv, hi, hmt⟩
  have hdv : HasDeny (g :: rules) item a s ↔ HasDeny rules item a s := by
    constructor
    · rintro ⟨q, hq, hv, hi, hmt⟩
      rcases List.mem_cons.mp hq with rfl | hq
      · rw [hverb] at hv
        cases hv
      · exact ⟨q, hq, hv, hi, hmt⟩
    · rintro ⟨q, hq, hv, hi, hmt⟩
      exact ⟨q, List.mem_cons_of_mem g hq, hv, hi, hmt⟩
  apply bool_eq_of_iff_true
  rw [visible_iff, visible_iff]
  exact ⟨fun h => ⟨hgv.mp h.1, (not_congr hov).mp h.2.1, (not_congr hdv).mp h.2.2⟩,
    fun h => ⟨hgv.mpr h.1, (not_congr hov).mpr h.2.1, (not_congr hdv).mpr h.2.2⟩⟩

/-- Two only rules naming the item, one of them not matching, hide it even when a give grants it
and the other only rule matches: every only rule must match, not any. -/
theorem all_only (rules : List Rule) (item : Item) (a : Agent) (s : Scope)
    (_hmatch : ∃ r ∈ rules, r.verb = .only ∧ r.item = item ∧ targetMatches r a s = true)
    (hfail : ∃ r ∈ rules, r.verb = .only ∧ r.item = item ∧ targetMatches r a s = false)
    (_hg : HasGive rules item a s) :
    visible rules item a s = false := by
  rw [visible_eq_false_iff]
  rintro ⟨-, hno, -⟩
  exact hno hfail

/-- A matching deny hides the item. -/
theorem deny_wins (rules : List Rule) (item : Item) (a : Agent) (s : Scope)
    (hd : HasDeny rules item a s) :
    visible rules item a s = false := by
  rw [visible_eq_false_iff]
  rintro ⟨-, -, hno⟩
  exact hno hd

/-- A matching deny hides the item even when a give grants it. -/
theorem deny_beats_give (rules : List Rule) (item : Item) (a : Agent) (s : Scope)
    (_hg : HasGive rules item a s) (hd : HasDeny rules item a s) :
    visible rules item a s = false :=
  deny_wins rules item a s hd

/-- A retired skill is never visible. -/
theorem retired_invisible (p : Policy) (item : Item) (a : Agent) (s : Scope)
    (h : p.retired item = true) :
    explain p item a s = false := by
  simp [explain, h]

/-- With demotion, the agent's native visibility in every discovered checkout is exactly what
that checkout resolves. -/
theorem demoted_keeps_user_visible (p : Policy) (a : Agent) (cs : List Repo) (c : Repo)
    (hc : c ∈ cs) :
    nativeDemoted p a cs c = repoResolved p a c := by
  funext i
  have hall : (cs.all fun c' => repoResolved p a c' i) = true → repoResolved p a c i = true :=
    fun h => (List.all_eq_true.mp h) c hc
  simp only [nativeDemoted, placed, demoted]
  cases hU : userResolved p a i <;> cases hA : (cs.all fun c' => repoResolved p a c' i) <;>
    cases hR : repoResolved p a c i <;> simp_all

/-- With the per-checkout lever, the agent's native visibility in every checkout is exactly what
that checkout resolves. -/
theorem lever_keeps_user_visible (p : Policy) (a : Agent) (c : Repo) :
    nativeLever p a c = repoResolved p a c := by
  funext i
  simp only [nativeLever, hideLever]
  cases hU : userResolved p a i <;> cases hR : repoResolved p a c i <;> simp_all

/-- Both placement strategies compile to the same native visibility: the checkout's own
resolution. This is the theorem to remember about `planLinks`. -/
theorem strategies_agree (p : Policy) (a : Agent) (cs : List Repo) (c : Repo) (hc : c ∈ cs) :
    nativeDemoted p a cs c = nativeLever p a c := by
  rw [demoted_keeps_user_visible p a cs c hc, lever_keeps_user_visible p a c]

/-- A link written into a family root read by `rd` is safe: every reader either resolves the
item in this checkout or already links it at user scope. -/
theorem shared_root_safe (rd : List Agent) (pl : Placement) (i : Item)
    (h : familyGuard rd pl i = true) :
    ∀ b ∈ rd, b ∈ seers rd pl i ∨ pl.atUser b i = true := by
  unfold familyGuard at h
  rw [Bool.or_eq_true, Bool.and_eq_true] at h
  rcases h with hEq | ⟨-, hall⟩
  · have hseers : seers rd pl i = rd := decide_eq_true_iff.mp hEq
    intro b hb
    exact Or.inl (hseers.symm ▸ hb)
  · intro b hb
    have hb' := (List.all_eq_true.mp hall) b hb
    rw [Bool.or_eq_true] at hb'
    rcases hb' with hs | hu
    · exact Or.inl (memAgent_eq_true_iff _ _ |>.mp hs)
    · exact Or.inr hu

/-- The user-scope fallback compiles to what the checkout resolves. The user "off" hides a fallback link
where the checkout does not resolve the item; the checkout's "on" keeps it visible where it does, together
with any link of the same name the checkout has of its own, which the "off" would hide by name. -/
theorem fallback_keeps_user_visible (p : Policy) (a : Agent) (linked proj : ItemSet) (c : Repo)
    (hproj : ∀ i, proj i = true → repoResolved p a c i = true)
    (hcover : ∀ i, repoResolved p a c i = true → userResolved p a i = false →
      proj i = true ∨ linked i = true) :
    nativeFallback p a linked proj c = repoResolved p a c := by
  funext i
  have hp := hproj i
  have hc := hcover i
  simp only [nativeFallback, mergedOff, checkoutOn, userOff, hideLever]
  cases hU : userResolved p a i <;> cases hR : repoResolved p a c i <;>
    cases hL : linked i <;> cases hP : proj i <;> simp_all

/-- With no plugin provider the plugin override is not written and the native view is the
personal copy. -/
theorem no_plugin_no_hide (personal : ItemSet) (item : Item) :
    pluginOverrideWritten false = false ∧
      (nativeWithPlugin false personal item).agree personal = true := by
  refine ⟨rfl, ?_⟩
  simp [ItemSet.agree, nativeWithPlugin, pluginOverrideWritten]

/-- With a provider, the plugin copy is present and the personal copy of the item is replaced by
it; every other personal item survives. -/
theorem provider_keeps_plugin_copy (personal : ItemSet) (item : Item) :
    nativeWithPlugin true personal item item = true ∧
      ∀ j ∈ allItems, j ≠ item → nativeWithPlugin true personal item j = personal j := by
  constructor
  · simp [nativeWithPlugin, pluginOverrideWritten, itemEq]
  · intro j _ hne
    have hj : itemEq j item = false := by simp [itemEq, hne]
    simp [nativeWithPlugin, pluginOverrideWritten, hj]

/-! ## 10. Differential test vectors

Each line prints one input and the model's answer, for comparison with `visible`/`explain`
(`src/policy/resolve.ts:60-93`) in the repository's own test suite. -/

def Verb.tag : Verb → String
  | .give => "give"
  | .only => "only"
  | .deny => "deny"
  | .use_plugin => "use_plugin"

def Agent.tag : Agent → String
  | .a0 => "a0"
  | .a1 => "a1"

def Repo.tag : Repo → String
  | .r0 => "r0"
  | .r1 => "r1"

def Item.tag : Item → String
  | .itA => "itA"
  | .itB => "itB"

def Scope.tag : Scope → String
  | .user => "user"
  | .repo r => r.tag

def Pat.tag : Pat → String
  | .star => "*"
  | .named r => r.tag

def OptListAgent.tag : Option (List Agent) → String
  | none => "*"
  | some as => "[" ++ String.intercalate "," (as.map Agent.tag) ++ "]"

def OptListPat.tag : Option (List Pat) → String
  | none => "*"
  | some ps => "[" ++ String.intercalate "," (ps.map Pat.tag) ++ "]"

def Rule.canon (r : Rule) : String :=
  s!"{Verb.tag r.verb} {Item.tag r.item} agents={OptListAgent.tag r.agents} repos={OptListPat.tag r.repos}"

def rulesCanon (rs : List Rule) : String :=
  "[" ++ String.intercalate " ; " (rs.map Rule.canon) ++ "]"

structure Vector where
  name : String
  rules : List Rule
  retired : ItemSet
  item : Item
  agent : Agent
  scope : Scope
  expected : Bool

def notRetired : ItemSet := fun _ => false
def retiredA : ItemSet := fun i => itemEq i .itA

def vectors : List Vector := [
  { name := "give-matches", rules := [⟨.give, .itA, none, none⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := true },
  { name := "no-rules", rules := [],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := false },
  { name := "two-only-one-failing", rules :=
      [⟨.give, .itA, none, none⟩, ⟨.only, .itA, none, none⟩,
       ⟨.only, .itA, none, some [.named .r1]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := false },
  { name := "two-only-both-matching", rules :=
      [⟨.give, .itA, none, none⟩, ⟨.only, .itA, none, none⟩,
       ⟨.only, .itA, none, some [.named .r0]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .repo .r0, expected := true },
  { name := "deny-with-give", rules :=
      [⟨.give, .itA, none, none⟩, ⟨.deny, .itA, none, some [.named .r0]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .repo .r0, expected := false },
  { name := "agent-scoped-give-owner", rules := [⟨.give, .itA, some [.a0], none⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := true },
  { name := "agent-scoped-give-other", rules := [⟨.give, .itA, some [.a0], none⟩],
    retired := notRetired, item := .itA, agent := .a1, scope := .user, expected := false },
  { name := "repo-scoped-give-in-repo", rules := [⟨.give, .itA, none, some [.named .r0]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .repo .r0, expected := true },
  { name := "repo-scoped-give-other-repo", rules := [⟨.give, .itA, none, some [.named .r0]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .repo .r1, expected := false },
  { name := "repo-scoped-give-user-scope", rules := [⟨.give, .itA, none, some [.named .r0]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := false },
  { name := "retired", rules := [⟨.give, .itA, none, none⟩],
    retired := retiredA, item := .itA, agent := .a0, scope := .user, expected := false },
  { name := "star-pattern-other-repo", rules := [⟨.give, .itA, none, some [.star]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .repo .r1, expected := true },
  { name := "star-pattern-user-scope", rules := [⟨.give, .itA, none, some [.star]⟩],
    retired := notRetired, item := .itA, agent := .a0, scope := .user, expected := true },
  { name := "missing-repos-means-star", rules := [⟨.give, .itA, none, none⟩],
    retired := notRetired, item := .itA, agent := .a1, scope := .repo .r1, expected := true }
]

#guard vectors.all (fun v => explain ⟨v.rules, v.retired⟩ v.item v.agent v.scope == v.expected)

#eval do
  for v in vectors do
    IO.println s!"VECTOR {v.name} rules={rulesCanon v.rules} retired={v.retired v.item} item={v.item.tag} agent={v.agent.tag} scope={v.scope.tag} visible={explain ⟨v.rules, v.retired⟩ v.item v.agent v.scope}"

/-! ## 11. Group expansion (`bundle:` and `source:`)

`expandItems` (`src/policy/resolve.ts:47-55`) replaces a `bundle:` or `source:` id in a rule's
items with its members before `explain` asks which rules name the item, so a group rule acts as
one rule per member. A `source:` id also keeps its own token; the model's universe has no item
for it, so only the members are modelled. `agentcfg source off` is a deny of the group with no
`agents` or `repos`. -/

inductive Group
  | g0
  deriving DecidableEq, Repr, BEq

inductive Ref
  | item (i : Item)
  | group (g : Group)
  deriving DecidableEq, Repr

structure GRule where
  verb : Verb
  ref : Ref
  agents : Option (List Agent)
  repos : Option (List Pat)
  deriving DecidableEq, Repr

/-- An item rule maps to itself; a group rule maps to one `Rule` per member of `m g`. -/
def expandRule (m : Group → ItemSet) (r : GRule) : List Rule :=
  match r.ref with
  | .item i => [⟨r.verb, i, r.agents, r.repos⟩]
  | .group g => allItems.filterMap fun i => if m g i then some ⟨r.verb, i, r.agents, r.repos⟩ else none

def expandRules (m : Group → ItemSet) (rs : List GRule) : List Rule := rs.flatMap (expandRule m)

def gexplain (m : Group → ItemSet) (retired : ItemSet) (rs : List GRule) (i : Item) (a : Agent)
    (s : Scope) : Bool :=
  explain ⟨expandRules m rs, retired⟩ i a s

/-- `agentcfg source off <alias>`: `deny source:<alias>` at the `everywhere` scope. -/
def offRule (g : Group) : GRule := ⟨.deny, .group g, none, none⟩

theorem mem_allItems (i : Item) : i ∈ allItems := by
  cases i <;> simp [allItems]

/-- Rules appended after the list that name only other items leave an item's visibility alone. -/
theorem visible_append_other (rules extra : List Rule) (item : Item) (a : Agent) (s : Scope)
    (h : ∀ r ∈ extra, r.item ≠ item) :
    visible (rules ++ extra) item a s = visible rules item a s := by
  have key : ∀ (v : Verb) (P : Rule → Prop),
      (∃ r ∈ rules ++ extra, r.verb = v ∧ r.item = item ∧ P r) ↔
        (∃ r ∈ rules, r.verb = v ∧ r.item = item ∧ P r) := by
    intro v P
    constructor
    · rintro ⟨r, hr, hv, hi, hp⟩
      rcases List.mem_append.mp hr with hr | hr
      · exact ⟨r, hr, hv, hi, hp⟩
      · exact absurd hi (h r hr)
    · rintro ⟨r, hr, hv, hi, hp⟩
      exact ⟨r, List.mem_append_left extra hr, hv, hi, hp⟩
  apply bool_eq_of_iff_true
  rw [visible_iff, visible_iff]
  have hg : HasGive (rules ++ extra) item a s ↔ HasGive rules item a s := key _ _
  have hf : HasFailingOnly (rules ++ extra) item a s ↔ HasFailingOnly rules item a s := key _ _
  have hd : HasDeny (rules ++ extra) item a s ↔ HasDeny rules item a s := key _ _
  rw [hg, hf, hd]

theorem expandRules_append (m : Group → ItemSet) (rs ts : List GRule) :
    expandRules m (rs ++ ts) = expandRules m rs ++ expandRules m ts := by
  simp [expandRules]

theorem mem_expand_off (m : Group → ItemSet) (g : Group) (r : Rule) :
    r ∈ expandRules m [offRule g] ↔ ∃ i, m g i = true ∧ r = ⟨.deny, i, none, none⟩ := by
  simp only [expandRules, List.flatMap_cons, List.flatMap_nil, List.append_nil, expandRule,
    offRule, List.mem_filterMap]
  constructor
  · rintro ⟨i, -, hi⟩
    by_cases hm : m g i = true
    · simp only [hm, ite_true, Option.some.injEq] at hi
      exact ⟨i, hm, hi.symm⟩
    · simp [hm] at hi
  · rintro ⟨i, hm, rfl⟩
    exact ⟨i, mem_allItems i, by simp [hm]⟩

/-- Turning a group off hides every member, whatever rules came before. -/
theorem group_off_hides_members (m : Group → ItemSet) (ret : ItemSet) (rs : List GRule)
    (g : Group) (i : Item) (a : Agent) (s : Scope) (h : m g i = true) :
    gexplain m ret (rs ++ [offRule g]) i a s = false := by
  unfold gexplain explain
  split
  · rfl
  · apply deny_wins
    refine ⟨⟨.deny, i, none, none⟩, ?_, rfl, rfl, rfl⟩
    rw [expandRules_append]
    exact List.mem_append_right _ ((mem_expand_off m g _).mpr ⟨i, h, rfl⟩)

/-- Turning a group off leaves every item outside it as it was. -/
theorem group_off_leaves_nonmembers (m : Group → ItemSet) (ret : ItemSet) (rs : List GRule)
    (g : Group) (i : Item) (a : Agent) (s : Scope) (h : m g i = false) :
    gexplain m ret (rs ++ [offRule g]) i a s = gexplain m ret rs i a s := by
  unfold gexplain explain
  split
  · rfl
  · rw [expandRules_append]
    apply visible_append_other
    intro r hr hri
    obtain ⟨j, hj, rfl⟩ := (mem_expand_off m g r).mp hr
    simp only at hri
    rw [hri, h] at hj
    exact Bool.noConfusion hj

/-- A skill deny inside a given group hides that skill and leaves its sibling visible. -/
theorem skill_deny_inside_group (m : Group → ItemSet) (g : Group) (i j : Item) (a : Agent)
    (s : Scope) (_hi : m g i = true) (hj : m g j = true) (hne : i ≠ j) :
    let rs : List GRule := [⟨.give, .group g, none, none⟩, ⟨.deny, .item i, none, none⟩]
    gexplain m (fun _ => false) rs i a s = false ∧ gexplain m (fun _ => false) rs j a s = true := by
  have hmem : ∀ v, (⟨v, j, none, none⟩ : Rule) ∈ expandRule m ⟨v, .group g, none, none⟩ := by
    intro v
    simp only [expandRule, List.mem_filterMap]
    exact ⟨j, mem_allItems j, by simp [hj]⟩
  refine ⟨?_, ?_⟩
  · simp only [gexplain, explain, Bool.false_eq_true, ite_false]
    apply deny_wins
    exact ⟨⟨.deny, i, none, none⟩, by simp [expandRules, expandRule], rfl, rfl, rfl⟩
  · simp only [gexplain, explain, Bool.false_eq_true, ite_false]
    apply any_give
    · refine ⟨⟨.give, j, none, none⟩, ?_, rfl, rfl, rfl⟩
      simp only [expandRules, List.flatMap_cons, List.mem_append]
      exact Or.inl (hmem .give)
    · intro r hr hv _
      simp only [expandRules, List.flatMap_cons, List.flatMap_nil, List.append_nil,
        List.mem_append] at hr
      rcases hr with hr | hr
      · simp only [expandRule, List.mem_filterMap] at hr
        obtain ⟨k, -, hk⟩ := hr
        by_cases hm : m g k = true
        · simp only [hm, ite_true, Option.some.injEq] at hk
          rw [← hk] at hv
          cases hv
        · simp [hm] at hk
      · simp only [expandRule, List.mem_singleton] at hr
        rw [hr] at hv
        cases hv
    · intro r hr hv hri
      simp only [expandRules, List.flatMap_cons, List.flatMap_nil, List.append_nil,
        List.mem_append] at hr
      rcases hr with hr | hr
      · simp only [expandRule, List.mem_filterMap] at hr
        obtain ⟨k, -, hk⟩ := hr
        by_cases hm : m g k = true
        · simp only [hm, ite_true, Option.some.injEq] at hk
          rw [← hk] at hv
          cases hv
        · simp [hm] at hk
      · simp only [expandRule, List.mem_singleton] at hr
        rw [hr] at hri
        exact absurd hri hne

/-- Every group rule naming `g0` over the verbs that affect `visible` and every target. -/
def groupRules : List GRule :=
  [Verb.give, Verb.only, Verb.deny].flatMap fun v =>
    [none, some [.a0], some [.a1]].flatMap fun ag =>
      [none, some [.star], some [.named .r0], some [.named .r1]].map fun rp =>
        ⟨v, .group .g0, ag, rp⟩

def gsubsetsUpTo (k : Nat) : List GRule → List (List GRule)
  | [] => [[]]
  | x :: xs =>
    gsubsetsUpTo k xs ++ (if k == 0 then [] else (gsubsetsUpTo (k - 1) xs).map fun s => x :: s)

def itemRules : List GRule :=
  allItems.flatMap fun i => (rulesFor i).map fun r => ⟨r.verb, .item r.item, r.agents, r.repos⟩

/-- Membership functions, rule sets of at most `k` group and item rules, items, agents and scopes
that break `group_off_hides_members` or `group_off_leaves_nonmembers`. -/
def badGroupOff (k : Nat) : List (Nat × List GRule × Item × Agent × Scope) :=
  (List.range 4).flatMap fun mask =>
    let m : Group → ItemSet := fun _ j => match j with
      | .itA => bit mask 0
      | .itB => bit mask 1
    (gsubsetsUpTo k (groupRules ++ itemRules)).flatMap fun rs =>
      allItems.flatMap fun i =>
        allAgents.flatMap fun a =>
          allScopes.filterMap fun s =>
            let off := gexplain m notRetired (rs ++ [offRule .g0]) i a s
            let ok := if m .g0 i then off == false else off == gexplain m notRetired rs i a s
            if ok then none else some (mask, rs, i, a, s)

#guard (badGroupOff 3).isEmpty

def Ref.tag : Ref → String
  | .item i => s!"skill:{i.tag}"
  | .group .g0 => "source:g0"

def GRule.canon (r : GRule) : String :=
  s!"{Verb.tag r.verb} {Ref.tag r.ref} agents={OptListAgent.tag r.agents} repos={OptListPat.tag r.repos}"

def membersCanon (s : ItemSet) : String :=
  "[" ++ String.intercalate "," ((allItems.filter s).map Item.tag) ++ "]"

structure GVector where
  name : String
  members : ItemSet
  rules : List GRule
  item : Item
  agent : Agent
  scope : Scope
  expected : Bool

def bothItems : ItemSet := fun _ => true
def onlyA : ItemSet := fun i => itemEq i .itA

def giveG0 : GRule := ⟨.give, .group .g0, none, none⟩

def gvectors : List GVector := [
  { name := "source-give-member", members := bothItems, rules := [giveG0],
    item := .itA, agent := .a0, scope := .user, expected := true },
  { name := "source-off-hides-member", members := bothItems, rules := [giveG0, offRule .g0],
    item := .itA, agent := .a0, scope := .user, expected := false },
  { name := "source-skill-deny-sibling", members := bothItems,
    rules := [giveG0, ⟨.deny, .item .itA, none, none⟩],
    item := .itB, agent := .a0, scope := .user, expected := true },
  { name := "source-off-leaves-nonmember", members := onlyA,
    rules := [⟨.give, .item .itB, none, none⟩, offRule .g0],
    item := .itB, agent := .a0, scope := .user, expected := true }
]

#guard gvectors.all (fun v =>
  gexplain (fun _ => v.members) notRetired v.rules v.item v.agent v.scope == v.expected)

#eval do
  for v in gvectors do
    IO.println s!"VECTOR {v.name} g0={membersCanon v.members} rules=[{String.intercalate " ; " (v.rules.map GRule.canon)}] item={v.item.tag} agent={v.agent.tag} scope={v.scope.tag} visible={gexplain (fun _ => v.members) notRetired v.rules v.item v.agent v.scope}"

end PolicyResolution
