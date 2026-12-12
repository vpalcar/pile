// Model of the review server's "newest state seen" overlay
// (packages/cli/src/review/writes.ts).
//
// One PR. GitHub's history is a list of states (open, draft, closed, merged), one per
// version (updatedAt); a merge is final.
// Reads lag: the search index holds some earlier version until it catches up, and a
// read by number can return an older version for a moment (replica lag). The server
// keeps the newest (draft, version) it has seen from any read or from a mutation's own
// answer, and shows any older read with it. Someone else may change the PR at any time.
//
// Spec: what is shown is exactly GitHub's state at the newest version the server knows
// of, never an older one, and never a state GitHub didn't have at that version.
//
//   quint run    docs/models/write_overlay.qnt --main=fixed --invariant=safe --max-steps=14 --max-samples=50000
//   quint verify docs/models/write_overlay.qnt --main=fixed --invariant=safe --max-steps=10   (Apalache; Java 21+)
// The variant that records the asked-for state against a later read must fail:
//   quint run    docs/models/write_overlay.qnt --main=buggy --invariant=safe --max-steps=14
module overlay {
  // true: the mutation's own answer is recorded (atomic); false: what was asked for,
  // stamped with the version of a separate read made afterwards (the old bug).
  const ATOMIC: bool

  var hist: List[str]
  var idxVer: int
  var ovSet: bool
  var ovDraft: str
  var ovVer: int
  var pending: bool
  var requested: str

  val ghVer = hist.length() - 1
  val ghDraft = hist[ghVer]

  // writes.apply on a read of version v.
  def shownVer(v: int): int = if (ovSet and v < ovVer) ovVer else v
  def shown(v: int): str = if (ovSet and v < ovVer) ovDraft else hist[v]

  // Learning only moves forward.
  def learnFrom(v: int): bool = not(ovSet) or v > ovVer

  // The shown state is GitHub's at the shown version, for every possible read.
  val exact = 0.to(ghVer).forall(v => shown(v) == hist[shownVer(v)])
  // A read is never shown as something older than itself.
  val neverOlder = 0.to(ghVer).forall(v => shownVer(v) >= v)
  // Nothing changed since the newest state known: every read shows the truth.
  val correctsLag = (ovSet and ovVer == ghVer) implies 0.to(ghVer).forall(v => shown(v) == ghDraft)
  val sane = idxVer <= ghVer and ovVer <= ghVer
  val safe = exact and neverOlder and correctsLag and sane

  action init = all {
    hist' = ["draft"], idxVer' = 0,
    ovSet' = false, ovDraft' = "draft", ovVer' = 0, pending' = false, requested' = "draft",
  }

  action unchangedOverlay = all { ovSet' = ovSet, ovDraft' = ovDraft, ovVer' = ovVer }

  val merged = ghDraft == "merged"

  // Ready / draft (on an open PR), or a merge: GitHub answers with the new state.
  action ourMutation = all {
    not(pending), ghVer < 6, not(merged), ghDraft != "closed",
    nondet d = Set("open", "draft", "merged").oneOf()
    all {
      hist' = hist.append(d),
      idxVer' = idxVer,
      requested' = d,
      if (ATOMIC) all {
        // The mutation answers with the PR's new state and version.
        ovSet' = true, ovDraft' = d, ovVer' = ghVer + 1, pending' = false,
      } else all {
        unchangedOverlay, pending' = true,
      },
    },
  }

  // Buggy variant only: record what was asked, stamped with the version read now.
  action readBack = all {
    pending,
    ovSet' = true, ovDraft' = requested, ovVer' = ghVer, pending' = false,
    hist' = hist, idxVer' = idxVer, requested' = requested,
  }

  action someoneElse = all {
    ghVer < 6, not(merged),
    nondet d = Set("open", "draft", "closed", "merged").oneOf()
    hist' = hist.append(d),
    idxVer' = idxVer, unchangedOverlay, pending' = pending, requested' = requested,
  }

  // Any read: the search index at idxVer, or a read by number at any version up to now
  // (a lagging replica). The server learns from it if it's newer than what it knows.
  action read = all {
    nondet v = 0.to(ghVer).oneOf()
    all {
      if (learnFrom(v)) all { ovSet' = true, ovDraft' = hist[v], ovVer' = v } else unchangedOverlay,
      hist' = hist, idxVer' = idxVer, pending' = pending, requested' = requested,
    },
  }

  action indexCatchesUp = all {
    idxVer < ghVer,
    nondet v = (idxVer + 1).to(ghVer).oneOf()
    idxVer' = v,
    hist' = hist, unchangedOverlay, pending' = pending, requested' = requested,
  }

  // Ten minutes pass: the PR is forgotten.
  action expire = all {
    ovSet,
    ovSet' = false, ovDraft' = ovDraft, ovVer' = ovVer,
    hist' = hist, idxVer' = idxVer, pending' = pending, requested' = requested,
  }

  action step = any { ourMutation, readBack, someoneElse, read, indexCatchesUp, expire }
}

module fixed {
  import overlay(ATOMIC = true).*
}

module buggy {
  import overlay(ATOMIC = false).*
}
