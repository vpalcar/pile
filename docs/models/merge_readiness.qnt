// Model of pile's merge rule for checks (packages/github/src/merge-rules.ts,
// required-checks.ts; used by `pile merge` through packages/cli/src/utils/merge-plan.ts and
// by the review app's merge button through ReviewService.mergeInfo/prStack) against
// GitHub's.
//
// GitHub merges a PR into the trunk once every check the trunk requires has passed; others
// don't matter. A required check that hasn't reported is "Expected" and blocks. The rules
// may name the app that must report a check: a run of that name from another app doesn't
// count for it. pile reads the rules when it can ("known"); when it can't, or they require
// nothing, every check counts. A PR's checks may not all be readable (no Checks access, a
// failed page): then they can't be judged by name.
//
// A stack 1 <- 2 <- 3 (1 on the trunk). CI may run only for PRs into the trunk, so the
// upper PRs' required checks may never report: pile warns rather than blocks for those
// PRs on their own. A stack merge lands every PR on the trunk:
//  - a GitHub stack is merged by GitHub at once (all or none), and GitHub judges every PR
//    in it by the trunk's rules where it sits (seen live: pile-sandbox#58, on an
//    unprotected branch, BLOCKED until the trunk's required checks reported on it);
//  - otherwise pile merges PR by PR, moving each onto the trunk first; GitHub judges each
//    there, and refusing one after merging those below leaves the stack half merged.
//
// Spec, with the rules known:
//  - agree: for the PR on the trunk, pile says mergeable exactly when GitHub does;
//  - optionalNeverBlocks: a check that isn't required (or another app's run) never blocks;
//  - noHalfMerge: a stack merge pile starts never stops halfway (GitHub refusing a PR
//    after merging the ones below);
//  - nativeAgree: pile offers a GitHub stack's merge exactly when GitHub would take it.
//
// Encoded for Apalache: two check names (build, lint) and three PRs, spelled out; every
// map is total over a fixed domain ("none": not reported), and nothing is built from
// sets of maps, so the symbolic encoding stays small.
//
//   quint run    docs/models/merge_readiness.qnt --main=fixed --invariant=safe --max-steps=12 --max-samples=50000
//   quint verify docs/models/merge_readiness.qnt --main=fixed --invariant=safe --max-steps=8   (Apalache; Java 21+)
// Variants that must fail (each drops one rule):
//   --main=perPR      the old `pile merge`: PR by PR, every check counting, no check of the whole stack first
//   --main=unreadTop  a stack merge doesn't block on the top PR's checks not all being read
//   --main=anyApp     a required check counts from any app
//   --main=nativeWarn a GitHub stack's upper PRs judged as off the trunk (required checks
//                     never run there only warned about: the rule before pile-sandbox#58)
module readiness {
  // pile merge judges the whole stack before merging any of it (else PR by PR, as before).
  const PREFLIGHT: bool
  // A stack merge blocks on any PR whose checks couldn't all be read, the top one included.
  const UNREAD_TOP: bool
  // A required check counts only from the app the rules name.
  const BY_APP: bool
  // A PR in a GitHub stack is judged as on the trunk.
  const NATIVE_ON_TRUNK: bool

  pure val NAMES = Set("build", "lint")
  // "none": not reported.
  pure val OUTCOMES = Set("none", "success", "failure", "pending")
  pure val PRS = Set(1, 2, 3) // 1 at the bottom (on the trunk), 3 on top

  // Which of the two checks the trunk requires; whether pile could read the rules; whether
  // they name the app.
  var reqBuild: bool
  var reqLint: bool
  var known: bool
  var pinned: bool
  // Whether the stack is a GitHub stack.
  var native: bool
  // Each PR's report per name: from the app the rules name (any app, when not pinned)...
  var checks: int -> str -> str
  // ...and from another app under the same name.
  var foreign: int -> str -> str
  // Whether pile could read all of a PR's checks.
  var readOk: int -> bool
  // The last stack merge pile started: up to which PR, how many GitHub merged (from the
  // bottom), and whether the rules were known then.
  var top: int
  var mergedCount: int
  var knownAtMerge: bool

  def req(n: str): bool = if (n == "build") reqBuild else reqLint
  def requiresAny: bool = reqBuild or reqLint
  def own(p: int, n: str): str = checks.get(p).get(n)
  def other(p: int, n: str): str = foreign.get(p).get(n)
  pure def okOrNone(o: str): bool = o == "success" or o == "none"

  // ---- GitHub
  // A required check passed: the named app's report, or every report of that name.
  def ghPass(p: int, n: str): bool =
    if (pinned) own(p, n) == "success"
    else (own(p, n) != "none" or other(p, n) != "none") and okOrNone(own(p, n)) and okOrNone(other(p, n))
  // A PR on the trunk (the bottom, or one moved onto it): every required check passed.
  def ghAccepts(p: int): bool = (not(reqBuild) or ghPass(p, "build")) and (not(reqLint) or ghPass(p, "lint"))

  // ---- pile
  // Every report pile read passed (none read when it couldn't read them).
  def seenOk(p: int): bool =
    not(readOk.get(p)) or (okOrNone(own(p, "build")) and okOrNone(own(p, "lint")) and okOrNone(other(p, "build")) and okOrNone(other(p, "lint")))
  // The reports pile counts for a required check: the named app's, or every one of that name.
  def useOther: bool = not(BY_APP and pinned)
  def reported(p: int, n: str): bool = own(p, n) != "none" or (useOther and other(p, n) != "none")
  def hasOutcome(p: int, n: str, o: str): bool = own(p, n) == o or (useOther and other(p, n) == o)
  def rulesKnown: bool = known and requiresAny
  def judged(p: int): bool = rulesKnown and readOk.get(p)
  def onTrunk(p: int): bool = p == 1 or (native and NATIVE_ON_TRUNK)

  def failing(p: int, n: str): bool = req(n) and hasOutcome(p, n, "failure")
  def waiting(p: int, n: str): bool =
    req(n) and ((not(reported(p, n)) and onTrunk(p)) or (hasOutcome(p, n, "pending") and not(hasOutcome(p, n, "failure"))))
  def unreported(p: int, n: str): bool = req(n) and not(reported(p, n)) and not(onTrunk(p))
  def checksOk(p: int): bool =
    if (judged(p)) not(failing(p, "build") or failing(p, "lint") or waiting(p, "build") or waiting(p, "lint"))
    else seenOk(p)

  // A PR of a stack merge up to `t` (the PR alone when t == 1). GitHub's own merge state
  // is only read for the PR the merge is for, and only says "blocked" on the trunk.
  def pileOk(p: int, t: int): bool = and {
    checksOk(p),
    // A required check never run above the bottom: GitHub would refuse it, merged PR by PR
    // (in a GitHub stack it is waited for already).
    (native and not(NATIVE_ON_TRUNK)) or not(judged(p)) or not(unreported(p, "build") or unreported(p, "lint")),
    // Checks not all read (rules unknown, or requiring some): whether its required ones ran
    // can't be told. (Not in a GitHub stack: GitHub merges it at once, so it can't stop halfway.)
    not(not(readOk.get(p)) and t > 1 and not(native) and (p < t or UNREAD_TOP) and not(known and not(requiresAny))),
    not(p == t and t == 1) or ghAccepts(1),
  }
  def pileStackOk(t: int): bool = pileOk(1, t) and (t < 2 or pileOk(2, t)) and (t < 3 or pileOk(3, t))

  // The old `pile merge`: each PR just before merging it, every check counting.
  def oldOk(p: int): bool = seenOk(p) and (not(onTrunk(p)) or ghAccepts(p))

  // How many of the PRs up to `t` merge, from the bottom, while each is accepted.
  pure def prefix(t: int, a: bool, b: bool, c: bool): int =
    if (not(a)) 0 else if (t == 1 or not(b)) 1 else if (t == 2 or not(c)) 2 else 3

  // ---- spec
  // A stack merge that stopped halfway: something merged, not all of it.
  def halfMerged: bool = mergedCount > 0 and mergedCount < top
  val noHalfMerge = knownAtMerge implies not(halfMerged)
  val agree = (rulesKnown and readOk.get(1)) implies (pileOk(1, 1) == ghAccepts(1))
  val optionalNeverBlocks = (rulesKnown and readOk.get(1) and ghAccepts(1)) implies checksOk(1)
  val nativeAgree = (native and rulesKnown and readOk.get(1) and readOk.get(2) and readOk.get(3)) implies and {
    pileStackOk(2) == (ghAccepts(1) and ghAccepts(2)),
    pileStackOk(3) == (ghAccepts(1) and ghAccepts(2) and ghAccepts(3)),
  }
  val safe = noHalfMerge and agree and optionalNeverBlocks and nativeAgree

  action init = all {
    nondet rb = Set(true, false).oneOf()
    nondet rl = Set(true, false).oneOf()
    nondet k = Set(true, false).oneOf()
    nondet pin = Set(true, false).oneOf()
    nondet nat = Set(true, false).oneOf()
    all { reqBuild' = rb, reqLint' = rl, known' = k, pinned' = pin, native' = nat },
    checks' = PRS.mapBy(_ => NAMES.mapBy(_ => "none")),
    foreign' = PRS.mapBy(_ => NAMES.mapBy(_ => "none")),
    readOk' = PRS.mapBy(_ => true),
    top' = 0, mergedCount' = 0, knownAtMerge' = false,
  }

  action unchangedMerge = all { top' = top, mergedCount' = mergedCount, knownAtMerge' = knownAtMerge }
  action unchangedRules = all { reqBuild' = reqBuild, reqLint' = reqLint, known' = known, pinned' = pinned, native' = native }

  // A check reports (or re-reports) on some PR, from the named app or another one.
  action report = all {
    nondet p = PRS.oneOf()
    nondet n = NAMES.oneOf()
    nondet o = Set("success", "failure", "pending").oneOf()
    nondet fromOther = Set(true, false).oneOf()
    all {
      if (fromOther) all { foreign' = foreign.setBy(p, m => m.set(n, o)), checks' = checks }
      else all { checks' = checks.setBy(p, m => m.set(n, o)), foreign' = foreign },
    },
    readOk' = readOk, unchangedRules, unchangedMerge,
  }

  // A push: the PR's checks start over.
  action push = all {
    nondet p = PRS.oneOf()
    all { checks' = checks.set(p, NAMES.mapBy(_ => "none")), foreign' = foreign.set(p, NAMES.mapBy(_ => "none")) },
    readOk' = readOk, unchangedRules, unchangedMerge,
  }

  // A read of a PR's checks fails (or works again).
  action flakyRead = all {
    nondet p = PRS.oneOf()
    nondet ok = Set(true, false).oneOf()
    readOk' = readOk.set(p, ok),
    checks' = checks, foreign' = foreign, unchangedRules, unchangedMerge,
  }

  // pile merges the stack up to `t`; GitHub merges what it accepts.
  action mergeStack = all {
    nondet t = PRS.oneOf()
    all {
      val count =
        if (native)
          // All or none, every PR judged as on the trunk.
          (if (pileStackOk(t) and prefix(t, ghAccepts(1), ghAccepts(2), ghAccepts(3)) == t) t else 0)
        else if (PREFLIGHT)
          // Each moved onto the trunk and merged, bottom first, while GitHub accepts.
          (if (pileStackOk(t)) prefix(t, ghAccepts(1), ghAccepts(2), ghAccepts(3)) else 0)
        else
          // PR by PR, each judged just before it's merged.
          prefix(t, oldOk(1) and ghAccepts(1), oldOk(2) and ghAccepts(2), oldOk(3) and ghAccepts(3))
      all { top' = t, mergedCount' = count, knownAtMerge' = rulesKnown },
    },
    checks' = checks, foreign' = foreign, readOk' = readOk, unchangedRules,
  }

  action step = any { report, push, flakyRead, mergeStack }
}

module fixed {
  import readiness(PREFLIGHT = true, UNREAD_TOP = true, BY_APP = true, NATIVE_ON_TRUNK = true).*
}

module perPR {
  import readiness(PREFLIGHT = false, UNREAD_TOP = true, BY_APP = true, NATIVE_ON_TRUNK = true).*
}

module unreadTop {
  import readiness(PREFLIGHT = true, UNREAD_TOP = false, BY_APP = true, NATIVE_ON_TRUNK = true).*
}

module anyApp {
  import readiness(PREFLIGHT = true, UNREAD_TOP = true, BY_APP = false, NATIVE_ON_TRUNK = true).*
}

module nativeWarn {
  import readiness(PREFLIGHT = true, UNREAD_TOP = true, BY_APP = true, NATIVE_ON_TRUNK = false).*
}
