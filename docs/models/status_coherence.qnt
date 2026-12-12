// Model of what a page shows for one PR as it changes, through the review server's
// overlays and caches added since write_overlay.qnt (packages/cli/src/review/service.ts,
// writes.ts):
//
//  - Auto-merge (AutoMergeSeen in writes.ts). GitHub doesn't move a PR's updatedAt when
//    auto-merge is turned on or off, so reads can't be ordered by it the way draft states
//    are (write_overlay.qnt). They're ordered by when they were made instead: a read made at
//    t says what GitHub had at some tick in [t - lag, t], LAG for a read of the PR, SLAG for
//    the inbox's search (SLAG = LAG, as in the code: search's fields were measured live
//    changing with the PR's own; a larger SLAG checks a search that trails further). The
//    newest state known (a read, or our own change as GitHub
//    answered it) stands over a read that differs from it unless even that read's earliest
//    tick is after the latest one the known state was seen at.
//  - The full inbox, built from one read and served (through the overlay) until rebuilt.
//  - An inbox row's checks judged by name, kept a minute per head commit (namedChecks):
//    used when GitHub's merge state for the PR doesn't settle it (blocked, a draft, or not
//    computed yet); when it says every required check passed, the row says so directly.
//    Kept ones are used only while GitHub's check counts are still those they came with.
//  - An inbox row reused while unchanged (enriched, the REST inbox): its checks read again
//    at most every KEPT while they run, never once they've finished.
//
// Time moves in ticks (about 20s). GitHub's state at each tick is kept as a list, so every
// value shown can be traced to the tick GitHub had it ("as of"). Checks only ever go from
// running to passed (one head commit), and a read of them is current; their counts move
// whenever a check finishes. Someone may change the PR at any tick; so may we.
//
// Spec, for each page (the inbox, the PR's page):
//   noFlip     a page never replaces what it shows with an older state of GitHub's
//   exact      what's shown is what GitHub had at the tick it's from
//   converges  once GitHub has been quiet for 2 SLAG, a fresh read shows its state; a
//              freshly built inbox row shows the checks as they are
//
//   quint run    docs/models/status_coherence.qnt --main=fixed --invariant=safe --max-steps=16 --max-samples=50000
//   quint verify docs/models/status_coherence.qnt --main=fixed --invariant=safe --max-steps=8   (Apalache; Java 21+)
// Each earlier version must fail:
//   quint run docs/models/status_coherence.qnt --main=heldAutoMerge --invariant=safe --max-steps=16
//   quint run docs/models/status_coherence.qnt --main=keptChecks --invariant=safe --max-steps=16
module coherence {
  // true: the newest auto-merge state seen stands over differing reads that may trail
  // it, and newer reads are learned from. false (the earlier code): only our own change,
  // over any read served within HOLD of it, whenever the read was made; nothing learned.
  const AM_LEARNS: bool
  // true: kept named checks are reused only while GitHub's check counts are those they were
  // read with. false (the earlier code): for KEPT, whatever the counts say now.
  const KEPT_BY_ROLLUP: bool

  pure val LAG = 1    // the most a read of the PR trails GitHub (READ_LAG_MS)
  pure val SLAG = 1   // the inbox's search (READ_LAG_MS too)
  pure val HOLDS = 3  // our own change stands over search reads this long (OURS_OVER_SEARCH_MS)
  pure val HOLD = 3   // earlier code: our auto-merge change held a minute
  pure val KEPT = 3   // named checks kept a minute
  pure val MAXT = 8

  // `seen`: the latest tick it was seen so (a read's time, or our change's).
  // `hold`: our own change stands over search reads made before then.
  type Known = { set: bool, am: bool, seen: int, asOf: int, hold: int }
  type Shown = { am: bool, asOf: int, known: Known }

  // GitHub, per tick.
  var am: List[bool]      // auto-merge on
  var ck: List[bool]      // required checks passed (one head: running -> passed, for good)
  var dr: List[bool]      // draft
  // Server.
  var known: Known        // auto-merge: the newest seen (when it was read, as of when)
  var keptSet: bool
  var keptCk: bool
  var keptAt: int
  var keptSig: bool       // the check counts it was read with (here: whether they'd passed)
  var rowSet: bool        // the REST inbox's reused row
  var rowCk: bool
  var rowAt: int
  var memoSet: bool       // the full inbox
  var memoReadAt: int
  var memoAm: bool
  var memoAmAsOf: int
  var memoCk: bool
  // Pages: what each shows, and as of when.
  var inAm: bool
  var inAmAsOf: int
  var inCk: bool
  var inRestCk: bool
  var pgAm: bool
  var pgAmAsOf: int
  var flipped: bool

  val now = am.length() - 1

  // ---- The server's answers ------------------------------------------------------------

  // Auto-merge as served from a read made at `readAt` that says `read` as of `asOf`, and
  // what's known after it.
  def serveAm(read: bool, asOf: int, readAt: int, lag: int, search: bool): Shown =
    if (AM_LEARNS) {
      if (not(known.set) or (read != known.am and readAt - lag >= known.seen and not(search and readAt < known.hold)))
        { am: read, asOf: asOf, known: { set: true, am: read, seen: readAt, asOf: asOf, hold: 0 } }
      // Agreeing: it's the state known, as of whichever is newer; a newer read is learned.
      else if (read == known.am) {
        val newer = if (asOf > known.asOf) asOf else known.asOf
        { am: read, asOf: newer, known: { set: true, am: read, seen: if (readAt > known.seen) readAt else known.seen, asOf: newer, hold: known.hold } }
      }
      else { am: known.am, asOf: known.asOf, known: known }
    } else {
      if (known.set and read != known.am and now - known.asOf <= HOLD) { am: known.am, asOf: known.asOf, known: known }
      else { am: read, asOf: asOf, known: known }
    }

  // A row's checks, built now: GitHub's merge state says they passed (when it's computed,
  // and not a draft), or they're judged by name (kept, or read now).
  def keptUsable: bool = keptSet and now - keptAt < KEPT and (not(KEPT_BY_ROLLUP) or keptSig == ck[now])
  def rowChecks(computed: bool): bool =
    if (computed and ck[now] and not(dr[now])) true else if (keptUsable) keptCk else ck[now]
  // The REST inbox's row: reused while checks run (at most KEPT), and once they're done.
  def restReused: bool = rowSet and (rowCk or now - rowAt < KEPT)
  def restChecks: bool = if (restReused) rowCk else ck[now]

  // ---- Properties ---------------------------------------------------------------------

  // (Over a constant range, for Apalache.)
  def since(n: int, d: int): Set[int] = 0.to(MAXT).filter(s => s >= n - d and s <= n)
  val noFlip = not(flipped)
  val exact = all {
    am[inAmAsOf] == inAm, am[pgAmAsOf] == pgAm, inAmAsOf <= now, pgAmAsOf <= now,
    known.set implies (am[known.asOf] == known.am and known.asOf <= now),
  }
  val converges = all {
    since(now, 2 * SLAG).forall(s => am[s] == am[now]) implies all {
      since(now, LAG).forall(s => serveAm(am[s], s, now, LAG, false).am == am[now]),
      // (A search read: past our own change's hold.)
      (now >= known.hold) implies since(now, SLAG).forall(s => serveAm(am[s], s, now, SLAG, true).am == am[now]),
    },
    Set(true, false).forall(c => rowChecks(c) == ck[now]),
  }
  val safe = noFlip and exact and converges

  // ---- Actions ------------------------------------------------------------------------

  action init = all {
    am' = [false], ck' = [false], dr' = [false],
    known' = { set: false, am: false, seen: 0, asOf: 0, hold: 0 },
    keptSet' = false, keptCk' = false, keptAt' = 0, keptSig' = false,
    rowSet' = false, rowCk' = false, rowAt' = 0,
    memoSet' = false, memoReadAt' = 0, memoAm' = false, memoAmAsOf' = 0, memoCk' = false,
    inAm' = false, inAmAsOf' = 0, inCk' = false, inRestCk' = false,
    pgAm' = false, pgAmAsOf' = 0, flipped' = false,
  }

  action keepCaches = all {
    keptSet' = keptSet, keptCk' = keptCk, keptAt' = keptAt, keptSig' = keptSig,
    rowSet' = rowSet, rowCk' = rowCk, rowAt' = rowAt,
    memoSet' = memoSet, memoReadAt' = memoReadAt, memoAm' = memoAm, memoAmAsOf' = memoAmAsOf, memoCk' = memoCk,
  }
  action keepPages = all {
    inAm' = inAm, inAmAsOf' = inAmAsOf, inCk' = inCk, inRestCk' = inRestCk,
    pgAm' = pgAm, pgAmAsOf' = pgAmAsOf, flipped' = flipped,
  }
  action keepGitHub = all { am' = am, ck' = ck, dr' = dr }

  // Time passes; checks may finish; someone may change the PR on GitHub, or we do from the
  // app (GitHub's answer to our auto-merge change is its new state: known from then).
  action tick = all {
    now < MAXT,
    nondet passes = Set(true, false).oneOf()
    nondet change = Set("none", "ourAm", "otherAm", "otherDraft", "ourDraft").oneOf()
    val a = if (change == "ourAm" or change == "otherAm") not(am[now]) else am[now]
    val d = if (change == "otherDraft" or change == "ourDraft") not(dr[now]) else dr[now]
    // (A draft can't have auto-merge: GitHub turns it off.)
    val a2 = if (d) false else a
    all {
      am' = am.append(a2), ck' = ck.append(ck[now] or passes), dr' = dr.append(d),
      known' = if (change == "ourAm") { set: true, am: a2, seen: now + 1, asOf: now + 1, hold: now + 1 + HOLDS } else known,
      keepCaches, keepPages,
    },
  }

  // The full inbox is rebuilt: one read (its auto-merge possibly trailing), rows judged.
  action buildInbox = all {
    nondet s = since(now, SLAG).oneOf()
    nondet computed = Set(true, false).oneOf()
    val viaState = computed and ck[now] and not(dr[now])
    val reuse = not(viaState) and keptUsable
    all {
      memoSet' = true, memoReadAt' = now, memoAm' = am[s], memoAmAsOf' = s, memoCk' = rowChecks(computed),
      // A named read is kept, with the counts it came with.
      keptSet' = (keptSet or not(viaState)),
      keptCk' = if (viaState or reuse) keptCk else ck[now],
      keptAt' = if (viaState or reuse) keptAt else now,
      keptSig' = if (viaState or reuse) keptSig else ck[now],
      rowSet' = true, rowCk' = restChecks, rowAt' = if (restReused) rowAt else now,
      known' = known,
      keepGitHub, keepPages,
    },
  }

  // The inbox page polls: the full inbox, through the overlay as it stands now.
  action serveInbox = all {
    memoSet,
    val shown = serveAm(memoAm, memoAmAsOf, memoReadAt, SLAG, true)
    all {
      inAm' = shown.am, inAmAsOf' = shown.asOf, inCk' = memoCk, inRestCk' = rowCk,
      flipped' = (flipped or (shown.am != inAm and shown.asOf < inAmAsOf) or (inCk and not(memoCk)) or (inRestCk and not(rowCk))),
      known' = shown.known,
      pgAm' = pgAm, pgAmAsOf' = pgAmAsOf,
      keepCaches, keepGitHub,
    },
  }

  // The PR's page is read (it was invalidated, or its cache ran out): a read made now.
  action servePage = all {
    nondet s = since(now, LAG).oneOf()
    val shown = serveAm(am[s], s, now, LAG, false)
    all {
      pgAm' = shown.am, pgAmAsOf' = shown.asOf,
      flipped' = (flipped or (shown.am != pgAm and shown.asOf < pgAmAsOf)),
      known' = shown.known,
      inAm' = inAm, inAmAsOf' = inAmAsOf, inCk' = inCk, inRestCk' = inRestCk,
      keepCaches, keepGitHub,
    },
  }

  action step = any { tick, buildInbox, serveInbox, servePage }
}

module fixed {
  import coherence(AM_LEARNS = true, KEPT_BY_ROLLUP = true).*
}

module heldAutoMerge {
  import coherence(AM_LEARNS = false, KEPT_BY_ROLLUP = true).*
}

module keptChecks {
  import coherence(AM_LEARNS = true, KEPT_BY_ROLLUP = false).*
}
