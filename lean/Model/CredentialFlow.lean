/-!
# Credential flow through the policy classifier, capture and install

This model follows:

* `src/policy/parse.ts:44-53` — `CREDENTIAL_WORDS`, `SECRET_WORD`, `AUTH_HEADER`, `opaqueSegment`,
  `credentialName`.
* `src/policy/parse.ts:52-56` — `credentialParams`; `:59-62` — `assignmentCredential`.
* `src/policy/parse.ts:66-74` — `urlCredential`; `:78-89` — `headerCredential`, `flagCredential`;
  `:91-107` — `inlineCredential`; `:117-121` — `nativeCredential`, the same checks over an agent's
  native keys.
* `src/capture.ts:103-136` — `toDef`, its `capture_secret_inline` refusals (`:116-117`), and the
  native OAuth client secret it turns into a credential name (`:129-133`); `:157-170` — `safeValue`;
  `:281-286` — the refusal `needsYou` construction.
* `src/importer.ts:160-166` — the same refusal in the import plan.
* `src/redact.ts:1-20` — `REDACTED_NAME`, `NAME_PARAM`, `redactUrl` and its three passes. `install`
  prints a repo URL through it, and so does `remoteReasonLine` (`src/repo.ts:321-326`) for a git diagnostic,
  because git quotes the whole remote URL on a fetch or push failure.

The classifier modelled here is the one in the source: besides userinfo, a
non-empty query and an opaque path segment, a URL carries a credential when its
fragment holds credential-named `name=value` pairs (`&` or `;` separated, both
sides non-empty) or a `/`-separated fragment part is opaque, a header value names
a credential-marked header, and a `KEY=VALUE` token in any position (a flag's
value or a positional) has a credential-named key and a non-empty value.
`credentialName` is the `SECRET_WORD || AUTH_HEADER` test that the header, the
parameter and the assignment checks all use.

Assumptions, repeated in the report:

* Strings are ASCII, so `String.length` matches JS `String.length` for the
  20-character opaque rule.
* `new URL` normalisation (percent-decoding, default ports, relative resolution)
  is not modelled; the parser here is the textual decomposition the classifier
  needs.  A URL the modelled parser rejects is not credential bearing, which
  matches `urlCredential`'s `catch { return false }`.
* The public sinks modelled are the written policy text, the printed change
  summaries and the `needsYou` code and action.  The credential store and the
  native per-agent config may hold values.  The model does not check that a
  policy file which already contains a credential is rejected by `parsePolicy`.
* `redactUrl` is three textual passes, not a parse and re-render:
  `#name=value` and `?name=value` masking (`[?&;#]`, the name class stops at
  `&`, `;`, `#`, `=` and whitespace, the value class stops at `&`, `;`, `#` and
  whitespace, so a `;` in a query key or value starts a parameter), then the
  opaque-fragment pass (`#` plus 20 or more of `[A-Za-z0-9._~-]` holding a
  letter and a digit).  `redactName` is the second
  pass's name list, `CREDENTIAL_WORDS` plus `passwd` and `sig`, so every name the
  classifier marks is masked (`redact_covers_classifier`).
* Redaction does not mask an opaque **path** segment, while the classifier marks one
  as a credential.  `redactUrl` cannot tell `https://h/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b`
  from the legitimate `https://github.com/acme/skills-2026-release.git`, so masking it
  would replace real repository names; the model follows the code and leaves the path
  alone.  An `install` message can therefore still print a URL the classifier calls
  credential bearing.  This is an open decision, recorded, not a property proved here.
* The modelled `redactUrl` describes a URL.  Production runs the same three passes over
  free text, which is how `remoteReasonLine` (`src/repo.ts:321-326`) redacts a git
  diagnostic; the model returns a string it cannot parse as a URL unchanged and does
  not cover that use.
* The model renders the query from its parsed pairs, so a query with an empty
  parameter (`?a=1&&b=2`) renders as `?a=1&=&b=2`.  Production rewrites the raw
  query text and keeps `?a=1&&b=2`.
* `refusalAction` names the item; `refusal_leaks_nothing` therefore states that
  the refusal outcome is the *same* for any two refusing definitions rather than
  claiming a substring fact about the item name.

Unfinished proofs use `sorry`, which `lean-check.sh` rejects; the frozen
`.statements` file records types and definition bodies.
-/

namespace CredentialFlow

/-! ## String primitives -/

def mentions (needle hay : String) : Bool := hay.toLower.contains needle.toLower

/- `SECRET_WORD` of `src/policy/parse.ts:44`. -/
def secretWords : List String :=
  ["token", "key", "secret", "password", "auth", "credential", "cookie"]

/-- `secretWord s` is `SECRET_WORD.test s`. -/
def secretWord (s : String) : Bool := secretWords.any fun w => mentions w s

/-- `AUTH_HEADER` of `src/policy/parse.ts:45`. -/
def authHeaderNames : List String :=
  ["authorization", "proxy-authorization", "cookie", "set-cookie"]

def authHeaderName (s : String) : Bool := authHeaderNames.contains s.toLower

def isAsciiLetter (c : Char) : Bool := ('a' ≤ c && c ≤ 'z') || ('A' ≤ c && c ≤ 'Z')

def isAsciiDigit (c : Char) : Bool := '0' ≤ c && c ≤ '9'

def isSchemeChar (c : Char) : Bool := isAsciiLetter c || isAsciiDigit c || c = '+' || c = '-' || c = '.'

/-- `[\w.-]` of the flag regex in `inlineCredential`. -/
def isFlagNameChar (c : Char) : Bool :=
  isAsciiLetter c || isAsciiDigit c || c = '_' || c = '.' || c = '-'

def hasLetter (s : String) : Bool := s.toList.any isAsciiLetter

def hasDigit (s : String) : Bool := s.toList.any isAsciiDigit

/-- `opaqueSegment` of `src/policy/parse.ts:47`: 20 chars or more, a letter and a digit. -/
def opaqueSegment (seg : String) : Bool := seg.length ≥ 20 && hasLetter seg && hasDigit seg

/-- Split at the first occurrence of `c`; the right part keeps its separators. -/
def breakChar (c : Char) : List Char → Option (List Char × List Char)
  | [] => none
  | x :: xs =>
    if x = c then some ([], xs)
    else
      match breakChar c xs with
      | none => none
      | some (a, b) => some (x :: a, b)

/-- Split at the last occurrence of `c`, as `new URL` does for `@` in the authority. -/
def breakCharLast (c : Char) : List Char → Option (List Char × List Char)
  | [] => none
  | x :: xs =>
    match breakCharLast c xs with
    | some (a, b) => some (x :: a, b)
    | none => if x = c then some ([], xs) else none

def breakAt (c : Char) (s : String) : Option (String × String) :=
  match breakChar c s.toList with
  | none => none
  | some (a, b) => some (String.ofList a, String.ofList b)

def breakAtLast (c : Char) (s : String) : Option (String × String) :=
  match breakCharLast c s.toList with
  | none => none
  | some (a, b) => some (String.ofList a, String.ofList b)

def breakStr (sep s : String) : Option (String × String) :=
  match s.splitOn sep with
  | [] => none
  | [_] => none
  | x :: rest => some (x, String.intercalate sep rest)

/-! ## Header and `KEY=VALUE` classification -/

/-- The name matched by `/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*\S/`, the header test of
`headerCredential` (`src/policy/parse.ts:79`). -/
def headerName (value : String) : Option String :=
  match value.toList.dropWhile Char.isWhitespace with
  | [] => none
  | c :: cs =>
    if !isAsciiLetter c then none
    else
      let nameChar : Char → Bool := fun x => isAsciiLetter x || isAsciiDigit x || x = '_' || x = '-'
      let name := String.ofList ((c :: cs).takeWhile nameChar)
      match ((c :: cs).dropWhile nameChar).dropWhile Char.isWhitespace with
      | ':' :: after =>
        match after.dropWhile Char.isWhitespace with
        | [] => none
        | _ => some name
      | _ => none

/-- `credentialName` of `src/policy/parse.ts:49`: the name test that the header,
the parameter and the assignment checks share. -/
def credentialName (s : String) : Bool := secretWord s || authHeaderName s

/-- `headerCredential` of `src/policy/parse.ts:78-81`. -/
def headerCredential (value : String) : Bool :=
  match headerName value with
  | none => false
  | some n => credentialName n

/-- `assignmentName` of `src/policy/parse.ts`: the last `_`, `-` or `.` segment of
the name ends in a credential word (or the name is an auth header name). -/
def assignmentName (s : String) : Bool :=
  let seg := (((s.toList.splitOn '_').flatMap fun a => (a.splitOn '-').flatMap fun b => b.splitOn '.').getLast?.getD [])
  secretWords.any (fun w => (String.ofList seg).toLower.endsWith w) || authHeaderName s

/-- `assignmentCredential` of `src/policy/parse.ts`: `KEY=VALUE` with a
non-empty credential-named key and a non-empty value, split at the first `=`. -/
def assignmentCredential (value : String) : Bool :=
  match breakAt '=' value with
  | none => false
  | some (k, v) => !k.isEmpty && !v.isEmpty && assignmentName k

/-! ## URLs -/

structure Url where
  scheme : String
  userinfo : Option (String × String)
  host : String
  path : List String
  query : List (String × String)
  fragment : Option String
deriving Repr, DecidableEq

def parsePair (s : String) : String × String :=
  match breakAt '=' s with
  | none => (s, "")
  | some (k, v) => (k, v)

/-- Query and fragment pairs. An empty query string is no query at all, which
matches `u.search.length > 1` in `urlCredential`. -/
def parseQuery (q : String) : List (String × String) :=
  if q.isEmpty then [] else (q.splitOn "&").map parsePair

/-- Split a query or fragment into parameters on `&` and `;`, as `credentialParams` does. -/
def splitParams (s : String) : List String :=
  (s.toList.splitOn '&').flatMap fun part => (part.splitOn ';').map String.ofList

/-- `credentialParams` of `src/policy/parse.ts:52-56`: a `name=value` pair with both
sides non-empty and a credential-marked name. -/
def credentialParams (text : String) : Bool :=
  (splitParams text).any fun p =>
    match breakAt '=' p with
    | none => false
    | some (k, v) => !k.isEmpty && !v.isEmpty && credentialName k

/-- A fragment that carries credential-named pairs, or a `/`-separated part that is
opaque (`src/policy/parse.ts:71-72`). -/
def fragmentCredential (f : String) : Bool :=
  credentialParams f || (f.splitOn "/").any opaqueSegment

def schemeOk (scheme : String) : Bool :=
  match scheme.toList with
  | [] => false
  | c :: cs => isAsciiLetter c && cs.all isSchemeChar

/-- `URL_LIKE` plus the textual decomposition `new URL` performs. -/
def parseUrl (s : String) : Option Url :=
  match breakStr "://" s with
  | none => none
  | some (scheme, rest) =>
    if !schemeOk scheme then none
    else
      let (beforeFrag, fragment) :=
        match breakAt '#' rest with
        | none => (rest, none)
        | some (a, b) => (a, some b)
      let (beforeQuery, query) :=
        match breakAt '?' beforeFrag with
        | none => (beforeFrag, [])
        | some (a, b) => (a, parseQuery b)
      let (authority, path) :=
        match breakAt '/' beforeQuery with
        | none => (beforeQuery, [])
        | some (a, b) => (a, b.splitOn "/")
      let (userinfo, host) :=
        match breakAtLast '@' authority with
        | none => (none, authority)
        | some (u, h) =>
          (some (match breakAt ':' u with
            | none => (u, "")
            | some (a, b) => (a, b)), h)
      some { scheme, userinfo, host, path, query, fragment }

/-- `marked b xs` is `xs` when the classifier's mark `b` is set and empty
otherwise, so a mark that did not fire contributes no value that could leak. -/
def marked (b : Bool) (xs : List String) : List String := if b then xs else []

/-- Concatenate the payload of every mark that fired. -/
def gather : List (Bool × List String) → List String
  | [] => []
  | (b, xs) :: rest => marked b xs ++ gather rest

theorem gather_nil_of_clean : ∀ (ms : List (Bool × List String)),
    (ms.map fun m => m.1).any id = false → gather ms = []
  | [], _ => rfl
  | (b, xs) :: rest, h => by
    have h' : b = false ∧ (rest.map fun m => m.1).any id = false := by
      simpa [List.any_cons, Bool.or_eq_false_iff] using h
    obtain ⟨hb, hr⟩ := h'
    simp [gather, marked, hb, gather_nil_of_clean rest hr]

def Url.hasUserinfo (u : Url) : Bool :=
  match u.userinfo with
  | none => false
  | some (a, b) => !a.isEmpty || !b.isEmpty

def Url.hasQuery (u : Url) : Bool := !u.query.isEmpty

def Url.hasOpaqueSegment (u : Url) : Bool := u.path.any opaqueSegment

def Url.hasCredFragment (u : Url) : Bool :=
  match u.fragment with
  | none => false
  | some f => fragmentCredential f

/-- The classifier's marks for one URL: one entry per credential class, each with
the value it exposes. -/
def Url.marks (u : Url) : List (Bool × List String) :=
  [ (u.hasUserinfo, match u.userinfo with | none => [] | some (a, b) => [a, b]),
    (u.hasQuery, u.query.flatMap fun p => [p.1, p.2]),
    (u.hasOpaqueSegment, u.path),
    (u.hasCredFragment, u.fragment.toList) ]

/-- `urlCredential` of `src/policy/parse.ts:66-74`: userinfo, a non-empty query, an
opaque path segment, or a credential fragment. -/
def Url.cred (u : Url) : Bool := (u.marks.map fun m => m.1).any id

/-- Every value the URL exposes through a fired mark. -/
def Url.creds (u : Url) : List String := gather u.marks

theorem creds_nil_of_clean (u : Url) (h : u.cred = false) : u.creds = [] :=
  gather_nil_of_clean u.marks h

def urlCredsOf : Option String → List String
  | none => []
  | some u =>
    match parseUrl u with
    | none => []
    | some p => p.creds

def urlCredentialStr (s : String) : Bool :=
  match parseUrl s with
  | none => false
  | some u => u.cred

/-! ## Tokens as the classifier sees them -/

inductive Tok where
  | flag (name : String) (value : Option String)
  | pos (text : String)
deriving Repr, DecidableEq

/-- `/^--?([\w.-]+)(?:=(.*))?$/` of `inlineCredential`. -/
def flagSplit (s : String) : Option (String × Option String) :=
  match s.toList with
  | '-' :: '-' :: rest => flagSplitBody rest
  | '-' :: rest => flagSplitBody rest
  | _ => none
where
  flagSplitBody (rest : List Char) : Option (String × Option String) :=
    let name := rest.takeWhile isFlagNameChar
    if name.isEmpty then none
    else
      match rest.dropWhile isFlagNameChar with
      | [] => some (String.ofList name, none)
      | '=' :: value => some (String.ofList name, some (String.ofList value))
      | _ => none

/-- The argument walk of `inlineCredential`. Every argument is scanned on its own;
a flag's value is only *peeked* at, matching the `continue` in the source loop. -/
def parseArgs : List String → List Tok
  | [] => []
  | [a] =>
    match flagSplit a with
    | some (name, some v) => [.flag name (some v)]
    | some (name, none) => [.flag name none]
    | none => [.pos a]
  | a :: v :: rest =>
    match flagSplit a with
    | some (name, some val) => .flag name (some val) :: parseArgs (v :: rest)
    | some (name, none) =>
      if v.startsWith "-" then .flag name none :: parseArgs (v :: rest)
      else .flag name (some v) :: parseArgs (v :: rest)
    | none => .pos a :: parseArgs (v :: rest)

/-- `/^headers?$/i`, the flags whose value is a header line. -/
def headerFlagNames : List String := ["header", "headers"]

def headerFlagName (name : String) : Bool := headerFlagNames.contains name.toLower

def flagNameCredential (name : String) (value : Option String) : Bool :=
  match value with
  | none => false
  | some v => secretWord name && !v.isEmpty

/-- The classifier's marks for one argument token: the secret-named flag, the
header line, the URL and the `KEY=VALUE` token, each with the value it exposes. -/
def Tok.marks : Tok → List (Bool × List String)
  | .flag _ none => []
  | .flag name (some v) =>
    [ (flagNameCredential name (some v), [v]),
      (headerFlagName name && headerCredential v, [v]),
      (urlCredentialStr v, urlCredsOf (some v)),
      (assignmentCredential v, [v]) ]
  | .pos t =>
    [ (headerCredential t, [t]),
      (urlCredentialStr t, urlCredsOf (some t)),
      (assignmentCredential t, [t]) ]

/-- `flagCredential` of `src/policy/parse.ts:83-89` and the positional test of
`inlineCredential` (`:102`): one disjunct per class. -/
def tokenCredential (t : Tok) : Bool := (t.marks.map fun m => m.1).any id

def tokenCreds (t : Tok) : List String := gather t.marks

theorem tokenCreds_nil (t : Tok) (h : tokenCredential t = false) : tokenCreds t = [] :=
  gather_nil_of_clean t.marks h

/-! ## The definition and its classification -/

/-- `clientSecret` is the native OAuth client secret (Pi `oauth.clientSecret`, Codex
`oauth.client_secret`) paired with the credential name capture stores it under.
`extras` are the native keys with no common model, each flattened to its key and one
string value; capture writes them to the `native.<agent>` table. -/
structure Def where
  command : String
  args : List String
  url : Option String
  env : List (String × String)
  clientSecret : Option (String × String)
  extras : List (String × String)
deriving Repr, DecidableEq

def urlCredentialOf : Option String → Bool
  | none => false
  | some u => urlCredentialStr u

/-! ## The credential values a definition carries -/

/-- `nativeCredential` for one flattened native key: a credential-named key with text
under it, or a value the url, header or assignment checks mark. -/
def extraCredential (p : String × String) : Bool :=
  (credentialName p.1 && !p.2.isEmpty) || urlCredentialStr p.2 || headerCredential p.2 || assignmentCredential p.2

def extraCreds (p : String × String) : List String := marked (extraCredential p) [p.2]

/-- `inlineCredential ({ url, args })` or `nativeCredential` of the native keys, the
refusal condition. -/
def requiresRefusal (d : Def) : Bool :=
  urlCredentialOf d.url || (parseArgs d.args).any tokenCredential || d.extras.any extraCredential

def credentialValues (d : Def) : List String :=
  marked (urlCredentialOf d.url) (urlCredsOf d.url) ++ (parseArgs d.args).flatMap tokenCreds
    ++ d.extras.flatMap extraCreds

/-- Every sensitive value `d` carries: its credentials, its environment values and its
client secret. -/
def sensitiveValues (d : Def) : List String :=
  credentialValues d ++ d.env.map (fun p => p.2) ++ d.clientSecret.toList.map fun p => p.2

theorem flatMap_creds_nil : ∀ (ts : List Tok), ts.any tokenCredential = false →
    ts.flatMap tokenCreds = []
  | [], _ => by simp
  | t :: ts, h => by
    simp only [List.any_cons, Bool.or_eq_false_iff] at h
    obtain ⟨h1, h2⟩ := h
    simp [List.flatMap_cons, tokenCreds_nil t h1, flatMap_creds_nil ts h2]

theorem flatMap_extraCreds_nil : ∀ (xs : List (String × String)), xs.any extraCredential = false →
    xs.flatMap extraCreds = []
  | [], _ => by simp
  | x :: xs, h => by
    simp only [List.any_cons, Bool.or_eq_false_iff] at h
    obtain ⟨h1, h2⟩ := h
    simp [List.flatMap_cons, extraCreds, marked, h1, flatMap_extraCreds_nil xs h2]

theorem urlCredsOf_nil (u : Option String) (h : urlCredentialOf u = false) :
    urlCredsOf u = [] := by
  cases u with
  | none => rfl
  | some s =>
    have hs : urlCredentialStr s = false := by simpa [urlCredentialOf] using h
    cases hp : parseUrl s with
    | none => simp [urlCredsOf, hp]
    | some p =>
      have hcred : p.cred = false := by simpa [urlCredentialStr, hp] using hs
      simp [urlCredsOf, hp, creds_nil_of_clean p hcred]

/-! ## Policy rendering and the capture outcome -/

/-- The `[mcp.<item>]` block `capture` writes: command, args, env *names* and the client
secret's credential *name*. -/
def defBlock (item : String) (d : Def) : String :=
  "\n[mcp." ++ item ++ "]\ncommand = " ++ d.command
  ++ "\nargs = [" ++ String.intercalate ", " d.args ++ "]"
  ++ "\nurl = " ++ d.url.getD ""
  ++ "\nenv = [" ++ String.intercalate ", " (d.env.map fun p => p.1) ++ "]"
  ++ "\noauth = { client_secret = " ++ ((d.clientSecret.map fun p => p.1).getD "") ++ " }"
  ++ "\n[mcp." ++ item ++ ".native.agent]" ++ String.intercalate "" (d.extras.map fun p => "\n" ++ p.1 ++ " = " ++ p.2) ++ "\n"

/-- `d` with every environment *value* and the client secret *value* erased, keeping their names. -/
def eraseSecretValues (d : Def) : Def :=
  { d with env := d.env.map (fun p => (p.1, "")), clientSecret := d.clientSecret.map fun p => (p.1, "") }

inductive Outcome where
  /-- A refusal: reason code, `needsYou` action and the untouched policy text. -/
  | refused (code action policy : String)
  /-- A capture: new policy text, change summaries and the values sent to the store. -/
  | captured (policy : String) (changes : List String) (stored : List (String × String))
deriving Repr, DecidableEq

def refusalAction (item : String) : String :=
  "mcp:" ++ item ++ " has a credential in its url or args. Move the value into an "
  ++ "environment variable, reference the variable name under [mcp." ++ item
  ++ "] env in the policy, then sync again."

def captureSummary (item : String) : String :=
  "Defined mcp:" ++ item ++ " in the policy from the agent's config"

/-- `capture` (`src/capture.ts:281-286`) and `importMachine`
(`src/importer.ts:160-166`): a credential-bearing definition is refused and
nothing is written; otherwise the definition is written with its env and client
secret *names*, and their values go to the store. -/
def capture (policyText item : String) (d : Def) : Outcome :=
  if requiresRefusal d then
    .refused "capture_secret_inline" (refusalAction item) policyText
  else
    .captured (policyText ++ defBlock item d) [captureSummary item] (d.env ++ d.clientSecret.toList)

def Outcome.text : Outcome → String
  | .refused _ _ p => p
  | .captured p _ _ => p

def Outcome.changes : Outcome → List String
  | .refused .. => []
  | .captured _ c _ => c

def Outcome.stored : Outcome → List (String × String)
  | .refused .. => []
  | .captured _ _ s => s

/-- The public sinks of one stage: the written policy text, the printed changes,
and the `needsYou` code and action.  `stored` is not a public sink. -/
def Outcome.sinks : Outcome → List String
  | .refused code action _ => [code, action]
  | .captured p c _ => p :: c

/-- `safeValue` for a URL (`src/capture.ts:163-169`): the classifier decides, and a
URL that `new URL` cannot read is redacted rather than printed. -/
def safeUrl (u : String) : String :=
  match parseUrl u with
  | none => "[redacted]"
  | some p => if p.cred then "[redacted]" else u

/-! ## Redaction (`src/redact.ts:13`) -/

def renderPair (p : String × String) : String := p.1 ++ "=" ++ p.2

def Url.render (u : Url) : String :=
  u.scheme ++ "://"
  ++ (match u.userinfo with
      | none => ""
      | some (a, b) => (if b.isEmpty then a else a ++ ":" ++ b) ++ "@")
  ++ u.host
  ++ (if u.path.isEmpty then "" else "/" ++ String.intercalate "/" u.path)
  ++ (if u.query.isEmpty then "" else "?" ++ String.intercalate "&" (u.query.map renderPair))
  ++ (match u.fragment with | none => "" | some f => "#" ++ f)

/-- The second pass's name list (`src/redact.ts:9`): `CREDENTIAL_WORDS` plus the
password synonym `passwd` and the `sig` of a presigned URL. -/
def redactWords : List String := secretWords ++ ["passwd", "sig"]

def redactName (s : String) : Bool := redactWords.any fun w => mentions w s

/-- A parameter name as the second pass reads it: `[^=&;#\s]*`, so no `=`, `&`,
`;`, `#` or whitespace. -/
def isParamName (k : String) : Bool :=
  k.toList.all fun c => !c.isWhitespace && c ≠ '&' && c ≠ ';' && c ≠ '#'

/-- The second pass masks a parameter when its name is a well-formed redaction name. -/
def maskableName (k : String) : Bool := redactName k && isParamName k

/-- Every name the classifier treats as a credential is a name the redactor masks:
`redactWords` is `secretWords` plus `passwd` and `sig` (`src/redact.ts:9`). -/
theorem redact_covers_classifier (k : String) (h : secretWord k = true) : redactName k = true := by
  unfold secretWord at h
  unfold redactName
  rw [show redactWords = secretWords ++ ["passwd", "sig"] from rfl, List.any_append, h]
  rfl

/-- The form the second pass uses: a well-formed parameter name the classifier marks
is masked. -/
theorem maskable_covers_classifier (k : String) (h : secretWord k = true)
    (hp : isParamName k = true) : maskableName k = true := by
  unfold maskableName
  rw [redact_covers_classifier k h, hp]
  rfl

/-- The text the second pass drops: everything after the name up to the next `&`,
`;`, `#` or whitespace.  The remainder of the value stays. -/
def maskedValue (v : String) : String :=
  "[redacted]" ++ String.ofList (v.toList.dropWhile fun c => c ≠ '&' && c ≠ ';' && c ≠ '#' && !c.isWhitespace)

/-- One parameter after the second pass. -/
def maskSegment (seg : String) : String :=
  match breakAt '=' seg with
  | none => seg
  | some (k, v) => if maskableName k then k ++ "=" ++ maskedValue v else seg

/-- A `&`-separated segment after the second pass: each `;`-separated parameter in it is masked. -/
def maskSemi (seg : String) : String :=
  String.intercalate ";" ((seg.splitOn ";").map maskSegment)

/-- Every parameter of a query or fragment after the second pass. -/
def maskParams (s : String) : String :=
  String.intercalate "&" ((s.splitOn "&").map maskSemi)

/-- The name the second pass reads before a query pair's value: the key's text after its last
`;`, because `[?&;#]` lets a parameter start at a `;` inside the key (`?a;token=T`). -/
def queryName (k : String) : String :=
  String.ofList (((k.toList.splitOn ';').getLast?).getD [])

/-- A query pair's value after the second pass.  The pair is split on `&` only, so a `;` inside
the key or the value starts further parameters: the value's first part is masked when the key's
last `;` part is a redaction name, and the later parts are masked like any other parameter. -/
def maskQueryValue (k v : String) : String :=
  match v.toList.splitOn ';' with
  | [] => v
  | h :: rest =>
    String.intercalate ";"
      ((if maskableName (queryName k) then maskedValue (String.ofList h) else String.ofList h)
        :: rest.map fun s => maskSegment (String.ofList s))

theorem maskQueryValue_plain (k v : String) (h : ';' ∉ v.toList) :
    maskQueryValue k v = if maskableName (queryName k) then maskedValue v else v := by
  simp [maskQueryValue, List.splitOn_eq_singleton h]

/-- A well-formed parameter name holds no `;`, so the second pass reads all of it. -/
private theorem queryName_of_paramName (k : String) (h : isParamName k = true) : queryName k = k := by
  have hk : ';' ∉ k.toList := by
    intro hc
    simp only [isParamName, List.all_eq_true] at h
    simpa using h ';' hc
  simp [queryName, List.splitOn_eq_singleton hk]

/-- Joining the `;` parts of a value with `;` gives the value back. -/
private theorem intercalate_semi_splitOn (v : String) :
    String.intercalate ";" ((v.toList.splitOn ';').map String.ofList) = v := by
  apply String.toList_injective
  rw [show ";" = String.singleton ';' from rfl, String.toList_intercalate, String.toList_singleton,
    List.map_map]
  simp [List.intercalate_splitOn]

/-- The character class of the opaque-fragment pass: `[A-Za-z0-9._~-]`. -/
def isFragmentChar (c : Char) : Bool :=
  isAsciiLetter c || isAsciiDigit c || c = '.' || c = '_' || c = '~' || c = '-'

/-- The leading run of the opaque-fragment pass is 20 or more characters long and
holds a letter and a digit. -/
def isOpaquePrefix (f : String) : Bool :=
  let run := f.toList.takeWhile isFragmentChar
  run.length ≥ 20 && run.any isAsciiLetter && run.any isAsciiDigit

/-- The third pass: an opaque run right after `#` becomes `[redacted]`; the rest of
the fragment stays. -/
def maskOpaquePrefix (f : String) : String :=
  if isOpaquePrefix f then
    "[redacted]" ++ String.ofList (f.toList.dropWhile isFragmentChar)
  else f

/-- A fragment after the second and third passes: secret-named parameter values
masked, other parameters kept, an opaque run replaced. -/
def redactFragment (f : String) : String := maskOpaquePrefix (maskParams f)

/-- The redacted URL: userinfo dropped, secret-named parameter values masked in the
query and in the fragment, an opaque fragment run replaced. -/
def Url.redact (u : Url) : Url :=
  { u with
    userinfo := u.userinfo.map fun _ => ("[redacted]", ""),
    query := u.query.map fun p => (p.1, maskQueryValue p.1 p.2),
    fragment := u.fragment.map redactFragment }

def redactUrl (s : String) : String :=
  match parseUrl s with
  | none => s
  | some u => u.redact.render

/-! ## `no_leak`

Three facts, one per way a value could reach a public sink. -/

/-- A refusal's sinks are identical for any two definitions that both refuse:
the outcome carries nothing from the definition, so none of either definition's
credentials can be in it. -/
theorem refusal_leaks_nothing (policyText item : String) (d₁ d₂ : Def)
    (h₁ : requiresRefusal d₁ = true) (h₂ : requiresRefusal d₂ = true) :
    capture policyText item d₁ = capture policyText item d₂ := by
  simp [capture, h₁, h₂]

/-- An accepted definition carries no credential value at all. -/
theorem accepted_has_no_credential_values (d : Def) (h : requiresRefusal d = false) :
    credentialValues d = [] := by
  simp only [requiresRefusal, Bool.or_eq_false_iff] at h
  obtain ⟨⟨hurl, hargs⟩, hext⟩ := h
  have hc : urlCredsOf d.url = [] := urlCredsOf_nil d.url hurl
  have ht : (parseArgs d.args).flatMap tokenCreds = [] := flatMap_creds_nil (parseArgs d.args) hargs
  have he : d.extras.flatMap extraCreds = [] := flatMap_extraCreds_nil d.extras hext
  simp [credentialValues, hc, ht, he, marked]

/-- The policy block never depends on an environment value or the client secret value,
so neither can reach the synced policy text. -/
theorem map_fst_erase (xs : List (String × String)) :
    (xs.map fun p => (p.1, "")).map (fun p => p.1) = xs.map fun p => p.1 := by
  induction xs with
  | nil => rfl
  | cons p rest ih => simp [ih]

theorem option_map_fst_erase (o : Option (String × String)) :
    (o.map fun p => (p.1, "")).map (fun p => p.1) = o.map fun p => p.1 := by
  cases o <;> rfl

theorem policy_block_ignores_secret_values (item : String) (d : Def) :
    defBlock item d = defBlock item (eraseSecretValues d) := by
  have he : (eraseSecretValues d).env.map (fun p => p.1) = d.env.map fun p => p.1 := map_fst_erase d.env
  have hc : (eraseSecretValues d).clientSecret.map (fun p => p.1) = d.clientSecret.map fun p => p.1 :=
    option_map_fst_erase d.clientSecret
  unfold defBlock
  rw [he, hc]
  rfl

/-- `no_leak`, accepted branch: an accepted definition carries no credential value,
and the policy text it produces is the policy text with every environment value and
the client secret value erased.  Together with `refusal_leaks_nothing` that covers
both outcomes. -/
theorem no_leak (policyText item : String) (d : Def) (h : requiresRefusal d = false) :
    credentialValues d = [] ∧
      (capture policyText item d).text = policyText ++ defBlock item (eraseSecretValues d) := by
  refine ⟨accepted_has_no_credential_values d h, ?_⟩
  have htext : (capture policyText item d).text = policyText ++ defBlock item d := by
    simp [capture, h, Outcome.text]
  rw [htext, policy_block_ignores_secret_values]

/-! ## `refusal_is_complete` -/

theorem refusal_is_complete (policyText item : String) (d : Def)
    (h : requiresRefusal d = true) :
    capture policyText item d
      = .refused "capture_secret_inline" (refusalAction item) policyText := by
  simp [capture, h]

/-- In a refusal the policy text comes back byte for byte and no change is made. -/
theorem refusal_keeps_policy_text (policyText item : String) (d : Def)
    (h : requiresRefusal d = true) :
    (capture policyText item d).text = policyText ∧ (capture policyText item d).changes = [] := by
  simp [capture, h, Outcome.text, Outcome.changes]

/-- No value of `secrets` is one of `o`'s public sinks (exact values, not substrings,
so this is decidable). -/
def LeakFree (secrets : List String) (o : Outcome) : Prop :=
  ∀ s ∈ secrets, s ∉ o.sinks

instance (secrets : List String) (o : Outcome) : Decidable (LeakFree secrets o) := by
  unfold LeakFree; infer_instance

/-- `no_leak`, refused branch: when the definition is refused, none of its sensitive
values is a public sink.  The two hypotheses are the only way this can fail: a
credential whose text happens to equal the reason code or the whole action
message.  The action is a fixed sentence plus the item name, so the hypotheses
hold unless the item name itself carries a credential. -/
theorem refusal_emits_nothing (policyText item : String) (d : Def)
    (h : requiresRefusal d = true)
    (hcode : ∀ s ∈ sensitiveValues d, s ≠ "capture_secret_inline")
    (hact : ∀ s ∈ sensitiveValues d, s ≠ refusalAction item) :
    LeakFree (sensitiveValues d) (capture policyText item d) := by
  intro s hs hmem
  rw [refusal_is_complete policyText item d h] at hmem
  simp only [Outcome.sinks, List.mem_cons, List.not_mem_nil, or_false] at hmem
  rcases hmem with h1 | h1
  · exact hcode s hs h1
  · exact hact s hs h1

/-! ## `redact_sound`

The structural facts, each for every URL. -/

theorem redact_userinfo_parts (u : Url) (a b : String) (h : u.redact.userinfo = some (a, b)) :
    a = "[redacted]" ∧ b = "" := by
  simp only [Url.redact] at h
  cases hu : u.userinfo with
  | none => simp [hu] at h
  | some p =>
    simp only [hu] at h
    cases h
    exact ⟨rfl, rfl⟩

/-- The redacted query keeps every parameter name, so masking never drops a
parameter. -/
theorem redact_query_names (u : Url) :
    u.redact.query.map (fun p => p.1) = u.query.map fun p => p.1 := by
  simp only [Url.redact]
  rw [List.map_map]
  apply List.map_congr_left
  intro p _
  rfl

/-- A parameter the second pass masks comes out as `[redacted]` followed by only
what its value text kept after the first `&`, `;` or whitespace, and by any
further `;`-separated parameters, each masked on its own. -/
theorem redact_query_secret (u : Url) (k v : String)
    (hm : (k, v) ∈ u.redact.query) (hk : maskableName k = true) :
    ∃ tail, v = "[redacted]" ++ tail := by
  simp only [Url.redact, List.mem_map] at hm
  obtain ⟨p, _, hpe⟩ := hm
  have h1 : p.1 = k := (Prod.ext_iff.mp hpe).1
  have h2 : maskQueryValue p.1 p.2 = v := (Prod.ext_iff.mp hpe).2
  have hp : isParamName k = true := by
    simp only [maskableName, Bool.and_eq_true] at hk
    exact hk.2
  have hcond : maskableName (queryName p.1) = true := by
    rw [h1, queryName_of_paramName k hp]; exact hk
  unfold maskQueryValue at h2
  split at h2
  · exact absurd ‹_› (List.splitOn_ne_nil _ _)
  · simp only [hcond, ↓reduceIte, maskedValue, String.intercalate_cons_append] at h2
    exact ⟨_, h2.symm⟩

/-- A parameter whose name the second pass does not mask is passed through
unchanged, which is what keeps `?x=1` and `?x=1;y=2` in a repository URL (for a
query whose later `;`-separated parameters the second pass leaves alone). -/
theorem redact_query_keeps_plain (u : Url) (p : String × String)
    (hs : ∀ q ∈ u.query, ∀ s ∈ (q.2.toList.splitOn ';').drop 1,
      maskSegment (String.ofList s) = String.ofList s)
    (hm : p ∈ u.redact.query) (hk : maskableName (queryName p.1) = false) : p ∈ u.query := by
  simp only [Url.redact, List.mem_map] at hm
  obtain ⟨q, hq, rfl⟩ := hm
  have hv : maskQueryValue q.1 q.2 = q.2 := by
    have hk' : maskableName (queryName q.1) = false := hk
    have hs' := hs q hq
    unfold maskQueryValue
    split
    · rfl
    · rename_i h rest heq
      rw [heq, List.drop_succ_cons, List.drop_zero] at hs'
      have hrest : rest.map (fun s => maskSegment (String.ofList s)) = rest.map String.ofList :=
        List.map_congr_left hs'
      simp only [hk', hrest, Bool.false_eq_true, ↓reduceIte]
      rw [← List.map_cons, ← heq, intercalate_semi_splitOn]
  simpa [hv] using hq

/-- An opaque fragment run is replaced by `[redacted]`, keeping whatever follows it
(the old `redact_drops_credential_fragment`, renamed: production masks the
fragment instead of dropping it). -/
theorem redact_fragment_masks_opaque (u : Url) (f : String) (h : u.fragment = some f)
    (ho : isOpaquePrefix (maskParams f) = true) :
    u.redact.fragment
      = some ("[redacted]" ++ String.ofList ((maskParams f).toList.dropWhile isFragmentChar)) := by
  have hfrag : u.redact.fragment = some (redactFragment f) := by
    simp only [Url.redact, h, Option.map_some]
  rw [hfrag, redactFragment, maskOpaquePrefix, ite_eq_left ho]

/-- A one-parameter fragment with a credential-marked name comes back with its value
masked and its name kept. -/
theorem redact_fragment_masks_secret_param (u : Url) (f k v : String)
    (h : u.fragment = some f) (hseg : f.splitOn "&" = [f]) (hsemi : f.splitOn ";" = [f]) (hb : breakAt '=' f = some (k, v))
    (hk : maskableName k = true) :
    u.redact.fragment = some (maskOpaquePrefix (k ++ "=" ++ maskedValue v)) := by
  simp [Url.redact, redactFragment, maskParams, maskSemi, h, hseg, hsemi, maskSegment, hb, hk]

/-- A URL the parser rejects is returned unchanged, which keeps plain paths. -/
theorem redact_plain (s : String) (h : parseUrl s = none) : redactUrl s = s := by
  simp [redactUrl, h]

/-! ## `safeValue` -/

theorem safe_url_hides_credential (u : String) (s : Url) (hp : parseUrl u = some s)
    (hc : s.cred = true) : safeUrl u = "[redacted]" := by
  simp [safeUrl, hp, hc]

theorem safe_url_keeps_clean_url (u : String) (s : Url) (hp : parseUrl u = some s)
    (hc : s.cred = false) : safeUrl u = u := by
  simp [safeUrl, hp, hc]

/-! ## `not_vacuous`

Vector corpus. `refused := true` means the pipeline refuses the definition;
`false` means it accepts it. The last column lists values that must not appear
in any public sink. -/

structure Vector where
  label : String
  defn : Def
  refused : Bool
  secrets : List String
deriving Repr

def mk (command : String) (args : List String) : Def :=
  { command := command, args := args, url := none, env := [], clientSecret := none, extras := [] }

def vectors : List Vector :=
  [ { label := "query token url", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp?api_key=TOKEN123"] },
    { label := "userinfo url", refused := true, secrets := ["pass", "user"],
      defn := mk "npx" ["-y", "mcp-remote", "https://user:pass@mcp.example.com/mcp"] },
    { label := "opaque path url", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "fragment token url", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token=TOKEN123"] },
    { label := "20-char opaque path segment", refused := true, secrets := ["abcdefghij1234567890"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/abcdefghij1234567890"] },
    { label := "semicolon fragment param", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#a=1;token=X"] },
    { label := "opaque second fragment part", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#abcdef/9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "opaque fragment url", refused := true, secrets := ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"] },
    { label := "--header Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "Authorization: Bearer TOKEN123"] },
    { label := "-H Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "-H", "Authorization: Bearer TOKEN123"] },
    { label := "--header=Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header=Authorization: Bearer TOKEN123"] },
    { label := "--headers=Authorization", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--headers=Authorization: Bearer TOKEN123"] },
    { label := "--header Cookie", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "Cookie: session=TOKEN123"] },
    { label := "--header X-Api-Key", refused := true, secrets := ["TOKEN123"],
      defn := mk "npx" ["-y", "srv", "--header", "X-Api-Key: TOKEN123"] },
    { label := "--env API_KEY=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "--env", "API_KEY=X"] },
    { label := "-e GITHUB_TOKEN=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "-e", "GITHUB_TOKEN=X"] },
    { label := "positional API_KEY=X", refused := true, secrets := ["X"],
      defn := mk "npx" ["-y", "srv", "API_KEY=X"] },
    { label := "--api-key=abc", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--api-key=abc"] },
    { label := "--cookie=abc", refused := true, secrets := ["abc"],
      defn := mk "npx" ["-y", "srv", "--cookie=abc"] },
    { label := "url field userinfo", refused := true, secrets := ["hunter2"],
      defn := { command := "npx", args := ["-y", "srv"], url := some "https://u:hunter2@h/mcp",
                env := [], clientSecret := none, extras := [] } },
    { label := "clean scoped package", refused := false, secrets := [],
      defn := mk "npx" ["-y", "@scope/server"] },
    { label := "clean remote url", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp"] },
    { label := "non-sensitive header name", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--header", "X-Trace: on"] },
    { label := "empty header value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "--header="] },
    { label := "plain fragment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#install"] },
    { label := "19-char path segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/o/some-repo-name-2024"] },
    { label := "20+ letter-only path segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/o/some-very-long-repo-name-here"] },
    { label := "fragment parts without an opaque segment", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote",
        "https://mcp.example.com/mcp#abcdef/123456789012345678901234"] },
    { label := "empty fragment param value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "mcp-remote", "https://mcp.example.com/mcp#access_token="] },
    { label := "empty KEY=VALUE value", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "API_KEY="] },
    { label := "non-secret KEY=VALUE", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "-e", "LOG_LEVEL=debug"] },
    { label := "assignment name with a credential word inside", refused := false, secrets := [],
      defn := mk "npx" ["-y", "srv", "-e", "KEYSTORE_PATH=/x", "TOKENIZERS_PARALLELISM=false", "AUTH_MODE=on", "AUTHOR=me"] },
    { label := "env value stays out of the policy", refused := false, secrets := ["sk-live-9f3a2b1c"],
      defn := { command := "npx", args := ["-y", "srv"], url := none,
                env := [("OPENAI_API_KEY", "sk-live-9f3a2b1c")], clientSecret := none, extras := [] } },
    { label := "client secret stays out of the policy", refused := false, secrets := ["cs-live-9f3a2b1c"],
      defn := { command := "", args := [], url := some "https://mcp.slack.com/mcp", env := [],
                clientSecret := some ("SLACK_CLIENT_SECRET", "cs-live-9f3a2b1c"), extras := [] } },
    { label := "native Authorization header", refused := true, secrets := ["TOKEN123"],
      defn := { command := "", args := [], url := some "https://mcp.example.com/mcp", env := [],
                clientSecret := none, extras := [("Authorization", "Bearer TOKEN123")] } },
    { label := "native token key", refused := true, secrets := ["abc123"],
      defn := { command := "", args := [], url := some "https://mcp.example.com/mcp", env := [],
                clientSecret := none, extras := [("bearerToken", "abc123")] } },
    { label := "native tool filter", refused := false, secrets := [],
      defn := { command := "", args := [], url := some "https://mcp.example.com/mcp", env := [],
                clientSecret := none, extras := [("directTools", "search"), ("excludeTools", "notion-query-data-sources")] } } ]

def vectorSinks (v : Vector) : List String :=
  (capture "# policy\n" "remote" v.defn).sinks

/-- Every vector's verdict, as the model computes it. -/
def verdicts : List (String × Bool) :=
  vectors.map fun v => (v.label, requiresRefusal v.defn)

/- The model refuses exactly the vectors listed as credential bearing. -/
#guard vectors.all fun v => requiresRefusal v.defn == v.refused

/- No vector's credential appears in any public sink of the pipeline. -/
#guard vectors.all fun v =>
  v.secrets.all fun s => (vectorSinks v).all fun sink => !sink.contains s

/- Accepting is not the same as refusing everything. -/
#guard vectors.any fun v => !v.refused

/- Reach guard: every refused vector really carries a credential value, so the
refusal theorems are not about empty value lists. -/
#guard vectors.all fun v => !v.refused || !(credentialValues v.defn).isEmpty

/- Reach guard: the model's notion of "sensitive" includes an environment value,
which is the value `no_leak` keeps out of the policy text. -/
#guard (sensitiveValues { command := "npx", args := [], url := none, env := [("OPENAI_API_KEY", "sk-live-9f3a2b1c")], clientSecret := none, extras := [] }).contains "sk-live-9f3a2b1c"

/- Reach guard: a client secret value is sensitive too, and `capture` sends it to the store. -/
#guard (sensitiveValues { command := "", args := [], url := some "https://h/mcp", env := [], clientSecret := some ("C", "cs-1"), extras := [] }).contains "cs-1"
#guard (capture "" "x" { command := "", args := [], url := some "https://h/mcp", env := [], clientSecret := some ("C", "cs-1"), extras := [] }).stored = [("C", "cs-1")]

/- Refusing is not the same as refusing everything: each modelled class is
exercised by a refused vector. -/
#guard ["query token url", "userinfo url", "opaque path url", "fragment token url",
        "opaque fragment url", "--header Authorization", "-H Authorization",
        "--header=Authorization", "--header Cookie", "--header X-Api-Key",
        "--env API_KEY=X", "-e GITHUB_TOKEN=X", "positional API_KEY=X",
        "--api-key=abc", "--cookie=abc", "url field userinfo",
        "--headers=Authorization", "20-char opaque path segment", "native Authorization header",
        "native token key"].all fun want =>
  vectors.any fun v => v.label == want && v.refused

/- Redaction corpus: repo URLs and the credential substrings each carries. -/
def redactCorpus : List (String × List String) :=
  [ ("https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git",
      ["PROBE_FAKE_TOKEN", "probe-user"]),
    ("https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN", ["PROBE_FAKE_TOKEN"]),
    ("https://ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e@github.com/acme/skills.git",
      ["ghp_9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e"]),
    ("https://gitlab.com/acme/skills.git?private_token=glpat-9f3a2b1c4d5e", ["glpat-9f3a2b1c4d5e"]),
    ("https://gitlab.com/acme/skills.git?Token=AbCdEf012345", ["AbCdEf012345"]),
    ("https://h.example.com/acme/skills.git?x=1&api_key=k_9f3a2b1c4d5e&y=2", ["k_9f3a2b1c4d5e"]),
    ("https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e", ["gh9f3a2b1c4d5e"]),
    ("https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h.example.com/acme/skills.git#a=1&token=X&b=2", ["X"]),
    ("https://h.example.com/acme/skills.git#access_token=9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b&x=1",
      ["9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"]),
    ("https://h/x.git?cookie=abc", ["abc"]),
    ("https://h/x.git#cookie=abc", ["abc"]),
    ("https://h/x.git#x=1;access_token=T", ["T"]),
    ("https://h/x.git?x=1;access_token=T", ["T"]),
    ("https://h/x.git?a;access_token=T", ["T"]) ]

/- Reach guard: every corpus URL is credential bearing to the classifier, so
redaction is asked about real credentials. -/
#guard redactCorpus.all fun p => urlCredentialStr p.1

/- No credential substring survives redaction. -/
#guard redactCorpus.all fun p => p.2.all fun s => !(redactUrl p.1).contains s

/- The fragment branch, byte for byte, as `redactUrl` produces it: the parameter is
kept and its value masked; other parameters are kept; an opaque run becomes
`[redacted]` and what follows it stays. -/
#guard redactUrl "https://h.example.com/acme/skills.git#access_token=gh9f3a2b1c4d5e"
  = "https://h.example.com/acme/skills.git#access_token=[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"
  = "https://h.example.com/acme/skills.git#[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git#a=1&token=X&b=2"
  = "https://h.example.com/acme/skills.git#a=1&token=[redacted]&b=2"

#guard redactUrl "https://h.example.com/acme/skills.git#access_token=9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b"
  = "https://h.example.com/acme/skills.git#access_token=[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git#9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b&x=1"
  = "https://h.example.com/acme/skills.git#[redacted]&x=1"

#guard redactUrl "https://h.example.com/acme/skills.git#access_token="
  = "https://h.example.com/acme/skills.git#access_token=[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git#x=1;access_token=gh9f3a2b1c4d5e"
  = "https://h.example.com/acme/skills.git#x=1;access_token=[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git#abcdef/123456789012345678901234"
  = "https://h.example.com/acme/skills.git#abcdef/123456789012345678901234"

/- A parameter whose name is not one of the second pass's names is untouched, and
`sig` is one of them even though the classifier's `SECRET_WORD` does not list it. -/
#guard redactUrl "https://h.example.com/acme/skills.git#a=1&b=2"
  = "https://h.example.com/acme/skills.git#a=1&b=2"

#guard redactUrl "https://h.example.com/acme/skills.git#sig=YWJjZA=="
  = "https://h.example.com/acme/skills.git#sig=[redacted]"

/- `cookie` is in both lists, so it is masked in a query and in a fragment. -/
#guard redactUrl "https://h/x.git?cookie=abc" = "https://h/x.git?cookie=[redacted]"

#guard redactUrl "https://h/x.git#cookie=abc" = "https://h/x.git#cookie=[redacted]"

/- Parameters with no credential name still pass through unchanged. -/
#guard redactUrl "https://h/x.git?page=2" = "https://h/x.git?page=2"

#guard redactUrl "https://h/x.git#readme" = "https://h/x.git#readme"

/- The classifier and the redaction both split on `;`, so a credential after a `;` is masked
in a fragment and in a query. -/
#guard redactUrl "https://h/x.git#x=1;access_token=T" = "https://h/x.git#x=1;access_token=[redacted]"

#guard redactUrl "https://h/x.git?x=1;access_token=T" = "https://h/x.git?x=1;access_token=[redacted]"

#guard redactUrl "https://h/x.git?access_token=T;x=1" = "https://h/x.git?access_token=[redacted];x=1"

/- A `;` inside a query key starts a parameter too, so the name after it is the one read. -/
#guard redactUrl "https://h/x.git?a;access_token=T" = "https://h/x.git?a;access_token=[redacted]"

#guard redactUrl "https://h/x.git?token;x=1" = "https://h/x.git?token;x=1"

#guard redactUrl "https://h/x.git?x=1;y=2" = "https://h/x.git?x=1;y=2"

/- A later `&`-separated parameter is masked even beside another credential. -/
#guard redactUrl "https://h/x.git?access_token=T&cookie=abc"
  = "https://h/x.git?access_token=[redacted]&cookie=[redacted]"

/- The two shapes the production test pins, byte for byte. -/
#guard redactUrl "https://127.0.0.1:1/skills.git?token=PROBE_FAKE_TOKEN"
  = "https://127.0.0.1:1/skills.git?token=[redacted]"

#guard redactUrl "https://h.example.com/acme/skills.git?token=YWJjZA=="
  = "https://h.example.com/acme/skills.git?token=[redacted]"

#guard redactUrl "https://probe-user:PROBE_FAKE_TOKEN@127.0.0.1:1/skills.git"
  = "https://[redacted]@127.0.0.1:1/skills.git"

/- A URL or path with no credential comes back unchanged. -/
#guard redactUrl "/Users/x/skills" = "/Users/x/skills"

#guard redactUrl "https://github.com/acme/skills.git" = "https://github.com/acme/skills.git"

#guard redactUrl "https://h.example.com/acme/skills.git#install"
  = "https://h.example.com/acme/skills.git#install"

/-! ## Differential vectors, printed at the top level as the brief asks -/

#eval do
  for v in vectors do
    IO.println s!"VECTOR {v.label} | args={repr v.defn.args} | url={repr v.defn.url} | refused={requiresRefusal v.defn} | expected={v.refused}"

/-- Every string of the differential redaction table: the corpus plus the plain
paths and parameter shapes checked against `redactUrl`. -/
def redactStrings : List String :=
  redactCorpus.map (fun p => p.1) ++
    [ "https://h.example.com/acme/skills.git#install",
      "https://h.example.com/acme/skills.git#sig=YWJjZA==",
      "https://h.example.com/acme/skills.git?token=YWJjZA==",
      "https://h.example.com/acme/skills.git#a=1&b=2",
      "https://h.example.com/acme/skills.git#access_token=",
      "https://h.example.com/acme/skills.git#x=1;access_token=gh9f3a2b1c4d5e",
      "https://h.example.com/acme/skills.git#abcdef/123456789012345678901234",
      "https://h.example.com/acme/skills.git#cookie=abc",
      "https://mcp.example.com/mcp#x=1;access_token=TOKEN123",
      "/Users/x/skills",
      "https://github.com/acme/skills.git" ]

#eval do
  for u in redactStrings do
    IO.println s!"REDACT {u} -> {redactUrl u}"

end CredentialFlow
