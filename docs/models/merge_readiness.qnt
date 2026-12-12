// Model of pile's merge rule for checks (packages/github/src/merge-rules.ts,
// required-checks.ts) against GitHub's: a PR merges into the trunk once every check the
// trunk requires has passed (success, neutral or skipped); others don't matter. A
// required check that hasn't reported is "Expected" and blocks. pile reads the required
// set when it can ("known"); when it can't, every reported check counts.
//
// A stack merge lands every PR of the stack on the trunk, so each must pass the trunk's
// required checks, whatever its own base requires.
//
// Not modelled: a PR not based on the trunk whose CI never reported a required check
// (CI often runs only for PRs into the trunk). pile warns rather than blocks there, and
// GitHub judges it once it's moved onto the trunk.
//
//   quint run    docs/models/merge_readiness.qnt --invariant=safe --max-steps=12 --max-samples=50000
//   quint verify docs/models/merge_readiness.qnt --invariant=safe --max-steps=6   (Apalache; Java 21+)
module merge_readiness {
  type Outcome = str // "success" | "neutral" | "failure" | "pending"
  pure val NAMES = Set("build", "test", "lint", "e2e")
  pure val OUTCOMES = Set("success", "neutral", "failure", "pending")
  pure val PRS = Set(1, 2, 3) // a stack: 1 at the bottom, 3 on top

  // The trunk's required checks, and whether pile could read them.
  var required: Set[str]
  var known: bool
  // Each PR's reported checks: name -> outcome (a name may be absent: not reported).
  var checks: int -> (str -> Outcome)

  pure def passed(o: Outcome): bool = o == "success" or o == "neutral"

  // GitHub: every required check reported and passed.
  def githubMergeable(pr: int): bool =
    required.forall(n => checks.get(pr).keys().contains(n) and passed(checks.get(pr).get(n)))

  // pile, known rules: required failing or waiting (running, or not reported) block.
  def failing(pr: int): Set[str] = required.filter(n => checks.get(pr).keys().contains(n) and checks.get(pr).get(n) == "failure")
  def waiting(pr: int): Set[str] =
    required.filter(n => not(checks.get(pr).keys().contains(n)) or checks.get(pr).get(n) == "pending")
  // pile, unknown rules: any reported check failing or running blocks.
  def anyBlocking(pr: int): bool = checks.get(pr).keys().exists(n => not(passed(checks.get(pr).get(n))))

  // (Rules known but requiring nothing: every check counts, as when they're unknown.)
  def pileMergeable(pr: int): bool =
    if (known and required.size() > 0) failing(pr).size() == 0 and waiting(pr).size() == 0 else not(anyBlocking(pr))

  // A stack merge up to `top`: every PR from the bottom to it.
  def pileStackMergeable(top: int): bool = PRS.filter(p => p <= top).forall(p => pileMergeable(p))
  def githubStackMergeable(top: int): bool = PRS.filter(p => p <= top).forall(p => githubMergeable(p))

  // Known rules: pile says exactly what GitHub says, PR by PR and for stacks.
  val agree = (known and required.size() > 0) implies PRS.forall(p => pileMergeable(p) == githubMergeable(p) and pileStackMergeable(p) == githubStackMergeable(p))
  // Unknown rules: pile never offers a merge GitHub would refuse... unless a required check
  // hasn't reported at all (pile can't know it's expected): GitHub refuses that merge itself.
  val conservative = not(known and required.size() > 0) implies PRS.forall(p => pileMergeable(p) and githubMergeable(p) == false implies
    required.exists(n => not(checks.get(p).keys().contains(n))))
  // Never blocked by a check that isn't required, when the rules are known.
  val optionalNeverBlocks = (known and required.size() > 0) implies PRS.forall(p =>
    (checks.get(p).keys().filter(n => not(required.contains(n))).exists(n => checks.get(p).get(n) == "failure") and githubMergeable(p)) implies pileMergeable(p))
  val safe = agree and conservative and optionalNeverBlocks

  action init = all {
    nondet r = NAMES.powerset().oneOf()
    nondet k = Set(true, false).oneOf()
    all { required' = r, known' = k },
    checks' = PRS.mapBy(_ => Map()),
  }

  // A check reports (or re-reports) on some PR.
  action report = all {
    nondet p = PRS.oneOf()
    nondet n = NAMES.oneOf()
    nondet o = OUTCOMES.oneOf()
    checks' = checks.set(p, checks.get(p).put(n, o)),
    required' = required, known' = known,
  }

  // A push: the PR's checks start over.
  action push = all {
    nondet p = PRS.oneOf()
    checks' = checks.set(p, Map()),
    required' = required, known' = known,
  }

  action step = any { report, push }
}
