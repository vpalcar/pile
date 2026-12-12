// Model of "merge when ready" in the review server (packages/cli/src/review/service.ts:
// autoMergeOption, setAutoMerge, autoMergeNow, detail; packages/github/src/auto-merge.ts).
//
// One PR into the trunk. GitHub holds whether auto-merge is on, the PR's merge state
// (blocked, dirty, clean, merged) and the repository's "Allow auto-merge" setting. Time
// moves in ticks (one tick ~ 20s). Reads lag: a PR read may return GitHub's state from up
// to LAG ticks ago, the inbox's search up to SLAG. The server caches a PR page for CACHE
// ticks and the inbox for ICACHE. Its own change is kept as an overlay for W ticks: a read
// that disagrees with it in that window is shown as the change instead (a lagging read).
// (The code now orders reads by when they were made: AutoMergeSeen in writes.ts. Our own
// change stands over the inbox's search for OURS_OVER_SEARCH_MS (W) and over reads of the PR
// for READ_LAG_MS; how reads are ordered among themselves is in status_coherence.qnt.)
// Someone else (agentpalcar on github.com) can turn it on or off at any time; checks pass
// (then GitHub merges a PR with it on), conflicts come and go, the setting is switched.
//
// What GitHub does, as observed live on vpalcar/pile-sandbox (2026-12-12):
//   - enable is accepted while blocked or dirty (it waits for conflicts to be resolved),
//     refused while clean/unstable ("nothing to wait for"), on a draft, or with the setting off;
//   - turning the setting off leaves an enabled request in place, and GitHub still merges it;
//   - a push by a collaborator with write access leaves it on;
//   - enabling what's on, or disabling what's off, succeeds and changes nothing;
//   - the request disappears from view when the PR merges (pile shows nothing for a merged PR).
//
// Spec:
//   settles     once nothing has changed for longer than the overlay window (and the
//               caches and lags), the page and the inbox show exactly GitHub's state;
//   ownShown    our own change shows at once and stays, if nobody else changed it since;
//   offerExact  pile offers it exactly where GitHub would take it (never where GitHub
//               refuses, nor hides it where GitHub would take it), and never where GraphQL
//               is blocked (turning it on needs GraphQL);
//   afterRefusal once GitHub refuses a request, the next read that has caught up is shown as is.
//
//   quint run    docs/models/auto_merge.qnt --main=fixed --invariant=safe --max-steps=16 --max-samples=50000
//   quint verify docs/models/auto_merge.qnt --main=fixed --invariant=safe --max-steps=8   (Apalache; Java 21+)
// Variants that must fail:
//   --main=stale       the overlay judged when the page was read, not when it's served
//                      (a cached page keeps an old overlay past its window): settles fails
//   --main=conflicts   not offered on a PR with conflicts (pile before this change): offerExact fails
//   --main=dropsOnAnyRefusal  any refusal drops our own change, even one that says nothing
//                      against it (it can be merged now, after our cancel): ownShown fails
module auto_merge {
  const SERVE_TIME: bool
  const OFFER_DIRTY: bool
  // true: a refusal drops our own change (an earlier version); false: it's kept (no refusal
  // contradicts it).
  const DROP_ANY: bool

  pure val W = 3       // overlay: a minute
  pure val LAG = 1     // a PR read trails GitHub by a moment
  pure val SLAG = 2    // the inbox's search, more
  pure val CACHE = 1   // a PR page is fresh for 15s
  pure val ICACHE = 1  // the inbox for 20s
  pure val MAXT = 10

  type Snap = { on: bool, st: str, allowed: bool }

  // GitHub, one entry per tick (the last one is now, and changes during the tick).
  var hist: List[Snap]
  var now: int
  // The last tick at which what pile should show changed (on/off, or merged).
  var lastChange: int
  // Someone else (or GitHub, merging) changed it since our own last change.
  var othersSince: bool
  // GitHub refused our last request; changedSince: someone else changed what's shown since.
  var refused: bool
  // (Ghost) when our own last accepted change was made, whatever pile keeps of it.
  var mine: { set: bool, at: int }
  var changedSince: bool
  // pile: our own change, the cached page's read, the cached inbox's read.
  var ov: { set: bool, on: bool, at: int }
  var page: { set: bool, at: int, read: Snap, built: bool }
  var inbox: { set: bool, at: int, read: Snap }

  val cur = hist[now]
  pure def shows(s: Snap): bool = s.on and s.st != "merged"
  val truth = shows(cur)

  // autoMergeNow: a read corrected by our own change while it's within the window.
  def corr(r: bool, t: int): bool = if (ov.set and t - ov.at <= W and r != ov.on) ov.on else r
  def shownAt(s: Snap, t: int): bool = s.st != "merged" and corr(s.on, t)
  // The page as served now: judged now, or (stale variant) as it was when read.
  val pageShown = if (SERVE_TIME) shownAt(page.read, now) else page.built
  // (The inbox has always been judged when served.)
  val inboxShown = shownAt(inbox.read, now)

  // GitHub takes "enable" (blocked or conflicting: something to wait for; setting on).
  pure def accepts(s: Snap): bool = not(s.on) and (s.st == "blocked" or s.st == "dirty") and s.allowed
  // pile's autoMergeOption on a read (GraphQL also gives GitHub's own viewerCanEnableAutoMerge,
  // false while it's on). mode: "graphql" (the flag came with the read), "rest" (GraphQL
  // failed for a moment: no flag) or "blocked" (GraphQL refused outright here).
  // (It ignores the flag on a read that has it on: that false isn't a refusal, and the read
  // may be from before our own cancel.)
  def offers(s: Snap, mode: str): bool = and {
    s.st != "merged",
    s.st != "clean",
    OFFER_DIRTY or s.st != "dirty",
    s.allowed,
    // Turning it on is a GraphQL mutation: not where GraphQL is blocked.
    mode != "blocked",
    not(mode == "graphql" and not(s.on) and not(accepts(s))),
  }

  pure def max(a: int, b: int): int = if (a > b) a else b
  def readAt(lag: int): Snap = hist[max(0, now - lag)]

  // The page offers "Merge when ready" where it doesn't show it on and the read allows it.
  def button(mode: str): bool = not(pageShown) and offers(page.read, mode)
  // Offered exactly where GitHub would take it, by the state the page shows.
  val offerExact = page.set implies and {
    Set("graphql", "rest").forall(m => button(m) == accepts(page.read.with("on", pageShown))),
    not(button("blocked")),
  }
  val settles = and {
    (page.set and now - page.at <= CACHE and now - lastChange > max(W, CACHE + LAG)) implies pageShown == truth,
    (inbox.set and now - inbox.at <= ICACHE and now - lastChange > max(W, ICACHE + SLAG)) implies inboxShown == truth,
  }
  val ownShown = (mine.set and not(othersSince)) implies and {
    (page.set and page.at >= mine.at and now - page.at <= CACHE) implies pageShown == truth,
    (inbox.set and inbox.at >= mine.at and now - inbox.at <= ICACHE) implies inboxShown == truth,
  }
  // Once GitHub has refused us, a page read since (the refusal invalidates it) that has caught
  // up shows GitHub's state, unless someone else has changed it since.
  val afterRefusal = (refused and not(changedSince) and page.set and page.read == cur) implies pageShown == truth
  val safe = settles and ownShown and offerExact and afterRefusal

  action init = {
    nondet st = Set("blocked", "dirty", "clean").oneOf()
    nondet allowed = Set(true, false).oneOf()
    val s0 = { on: false, st: st, allowed: allowed }
    all {
      hist' = [s0],
      now' = 0,
      lastChange' = 0,
      othersSince' = false,
      refused' = false,
      mine' = { set: false, at: 0 },
      changedSince' = false,
      ov' = { set: false, on: false, at: 0 },
      page' = { set: false, at: 0, read: s0, built: false },
      inbox' = { set: false, at: 0, read: s0 },
    }
  }

  // GitHub's state changes now.
  action gh(s: Snap): bool = all {
    hist' = hist.replaceAt(now, s),
    now' = now,
    lastChange' = if (shows(s) != shows(cur)) now else lastChange,
  }
  // Someone else's change: it counts against our overlay if it changes what's shown.
  action other(s: Snap): bool = all { gh(s), othersSince' = (othersSince or shows(s) != shows(cur)), refused' = refused, mine' = mine, changedSince' = (changedSince or shows(s) != shows(cur)), ov' = ov, page' = page, inbox' = inbox }

  action tick = all {
    now < MAXT,
    hist' = hist.append(cur),
    now' = now + 1,
    lastChange' = lastChange, othersSince' = othersSince, refused' = refused, mine' = mine, changedSince' = changedSince,
    ov' = ov, page' = page, inbox' = inbox,
  }

  action readPage = {
    nondet lag = 0.to(LAG).oneOf()
    val r = readAt(lag)
    all {
      page' = { set: true, at: now, read: r, built: shownAt(r, now) },
      hist' = hist, now' = now, lastChange' = lastChange, othersSince' = othersSince, refused' = refused, mine' = mine, changedSince' = changedSince, ov' = ov, inbox' = inbox,
    }
  }

  action readInbox = {
    nondet lag = 0.to(SLAG).oneOf()
    all {
      inbox' = { set: true, at: now, read: readAt(lag) },
      hist' = hist, now' = now, lastChange' = lastChange, othersSince' = othersSince, refused' = refused, mine' = mine, changedSince' = changedSince, ov' = ov, page' = page,
    }
  }

  // setAutoMerge(true): offered on the page (as served), the server reads the PR again
  // (it may lag), checks it's offered, then asks GitHub. Refused or not, the page is read anew.
  action ourEnable = {
    nondet lag = 0.to(LAG).oneOf()
    nondet graphql = Set("graphql", "rest", "blocked").oneOf()
    all {
      page.set,
      button(graphql),
      offers(readAt(lag), graphql),
      // (Already on: GitHub answers with the request as it is, as seen live.)
      if (accepts(cur) or (cur.on and cur.st != "merged")) all {
        gh(cur.with("on", true)),
        ov' = { set: true, on: true, at: now }, othersSince' = false, refused' = false, changedSince' = changedSince, mine' = { set: true, at: now },
      } else all {
        hist' = hist, now' = now, lastChange' = lastChange, othersSince' = othersSince, refused' = true, changedSince' = false, mine' = mine,
        // (Its refusal says nothing against our own earlier change: it's kept.)
        ov' = if (DROP_ANY) ov.with("set", false) else ov,
      },
      page' = page.with("set", false),
      inbox' = inbox,
    }
  }

  // setAutoMerge(false): GitHub turns it off unless the PR has merged.
  // GitHub turns it off (already off: a no-op it answers with "off", as seen live); only a
  // merged (merging) PR is refused ("Can't disable auto-merge").
  action ourCancel = all {
    page.set, pageShown,
    if (cur.st != "merged") all {
      gh(cur.with("on", false)),
      ov' = { set: true, on: false, at: now }, othersSince' = false, refused' = false, changedSince' = changedSince, mine' = { set: true, at: now },
    } else all {
      hist' = hist, now' = now, lastChange' = lastChange, othersSince' = othersSince, refused' = true, changedSince' = false, mine' = mine,
      // ("Can't disable": it's on, and merging. Our own "on" is kept; our own "off" is out of
      // date, and dropped.)
      ov' = if (DROP_ANY or not(ov.on)) ov.with("set", false) else ov,
    },
    page' = page.with("set", false),
    inbox' = inbox,
  }

  action someoneEnables = all { accepts(cur), other(cur.with("on", true)) }
  action someoneCancels = all { cur.on, cur.st != "merged", other(cur.with("on", false)) }
  // Required checks pass: GitHub merges it if auto-merge is on (the setting doesn't matter).
  action checksPass = all { cur.st == "blocked", other(cur.with("st", if (cur.on) "merged" else "clean")) }
  // A push: checks run again, or conflicts appear or are resolved.
  action push = {
    nondet st = Set("blocked", "dirty").oneOf()
    all { cur.st != "merged", other(cur.with("st", st)) }
  }
  action switchSetting = all { other(cur.with("allowed", not(cur.allowed))) }

  action step = any {
    tick, readPage, readInbox, ourEnable, ourCancel,
    someoneEnables, someoneCancels, checksPass, push, switchSetting,
  }
}

module fixed {
  import auto_merge(SERVE_TIME = true, OFFER_DIRTY = true, DROP_ANY = false).*
}

module stale {
  import auto_merge(SERVE_TIME = false, OFFER_DIRTY = true, DROP_ANY = false).*
}

module conflicts {
  import auto_merge(SERVE_TIME = true, OFFER_DIRTY = false, DROP_ANY = false).*
}

module dropsOnAnyRefusal {
  import auto_merge(SERVE_TIME = true, OFFER_DIRTY = true, DROP_ANY = true).*
}
