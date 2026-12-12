// Model of videos (and images) in a PR description across signed-URL refreshes
// (packages/review-web/src/components/Markdown.tsx: refresh, recover/settle, track, the
// [html] effect; src/lib/media.ts: withoutSignatures, currentSignatures, resign).
//
// One video in a private repo's description. GitHub signs its URL anew on every read
// (`?jwt=`, good for five minutes). The page polls; each read brings the description with
// new signatures (or the same, from a cache). The DOM keeps the element while only the
// signatures change. Signatures run out in the order they were issued. The browser
// fetches the video as it plays (range requests): a fetch with a signature that ran out
// fails (403/404; or GitHub is down) and the element errors, pausing; the page then points it at the newest
// signature it has, tries a few times, rests, tries again a couple of times, and gives up.
// A reload starts at 0 (currentTime reads 0 until it has loaded): where it was is kept in
// data-position and in the resume state of the first reload, and put back on
// loadedmetadata, playing again if it was meant to.
//
// Spec:
//   noSpuriousReload  a video is reloaded only after it failed (a refetch never reloads it);
//   retried           a failed video with a newer signature available is pointed at it
//                     (unless it's used up its tries: resting or given up);
//   bounded           at most MAX_RETRIES × (MAX_RESTS + 1) reloads per failure episode
//                     (an episode ends when it plays on past where it failed, or ends);
//   keepsPlace        a reload resumes where it was when it first failed.
//
//   quint run    docs/models/media_resign.qnt --main=fixed --invariant=safe --max-steps=40 --max-samples=100000
//   quint verify docs/models/media_resign.qnt --main=fixed --invariant=safe --max-steps=12   (Apalache; Java 21+)
// Must fail (refetches re-sign the video in place; resume from currentTime alone;
// an element that loaded after all kept as resting):
//   quint run    docs/models/media_resign.qnt --main=resignAll --invariant=safe --max-steps=24
//   quint run    docs/models/media_resign.qnt --main=noCarry --invariant=safe --max-steps=24
//   quint run    docs/models/media_resign.qnt --main=keepsResting --invariant=safe --max-steps=24
// (keepsResting is the code as merged in #70: an element that loaded after resting was
// still in `resting`, and the next read reloaded it.)
module media {
  const BUG: str // "none" | "resignAll" | "noCarry" | "keepsResting"
  pure val MAX_RETRIES = 3
  pure val MAX_RESTS = 2
  pure val LEN = 4 // the video's length, in ticks
  pure val MAXSIG = 7

  // GitHub: the newest signature in the description the page has; all up to expiredUpTo ran out.
  var latest: int
  var expiredUpTo: int
  var htmlPending: bool // a read arrived; its effect hasn't run

  // The element.
  var src: int // the signature it loads with
  var loading: bool // a load under way (src set; no metadata yet)
  var failed: bool
  var playing: bool // actually playing
  var intent: bool // dataset.playing: meant to play
  var pos: int // currentTime
  var mark: int // dataset.position
  var resume: { set: bool, at: int }

  // Markdown's bookkeeping.
  var failures: { set: bool, tries: int, at: int, rests: int }
  var restOver: bool // REST_MS has passed since the last try
  var stuck: bool
  var resting: bool

  // Ghost state for the spec.
  var badReload: bool
  var episodeLoads: int
  var episodeAt: int // where it was when this episode's first failure came (-1: none)
  var lostPlace: bool

  pure def live(s: int, upTo: int): bool = s > upTo

  action init = all {
    latest' = 0, expiredUpTo' = -1, htmlPending' = false,
    src' = 0, loading' = true, failed' = false, playing' = false, intent' = false, pos' = 0, mark' = 0,
    resume' = { set: false, at: 0 },
    failures' = { set: false, tries: 0, at: 0, rests: 0 }, restOver' = false, stuck' = false, resting' = false,
    badReload' = false, episodeLoads' = 0, episodeAt' = -1, lostPlace' = false,
  }

  val exhausted = failures.set and failures.tries >= MAX_RETRIES
  val retried = (failed and not(loading) and not(htmlPending) and latest != src) implies exhausted
  val noSpuriousReload = not(badReload)
  val bounded = episodeLoads <= MAX_RETRIES * (MAX_RESTS + 1)
  val keepsPlace = not(lostPlace)
  val safe = retried and noSpuriousReload and bounded and keepsPlace
  // Witnesses (each must be violated in `fixed`: the model reaches these states).
  val noSecondReload = episodeLoads < 2
  val neverRests = not(resting)
  val neverResumesMidway = not(resume.set and resume.at > 0 and loading and intent)

  // refresh(element), from Markdown.tsx: [handled, and the state after].
  // Returns the fields it touches as a record.
  pure def result(handled: bool, reload: bool, resting: bool, f: { set: bool, tries: int, at: int, rests: int }): { handled: bool, reload: bool, resting: bool, failures: { set: bool, tries: int, at: int, rests: int } } =
    { handled: handled, reload: reload, resting: resting, failures: f }
  val refreshR = {
    val f0 = failures
    val gone = f0.set and f0.tries >= MAX_RETRIES and f0.rests >= MAX_RESTS
    val rest = f0.set and f0.tries >= MAX_RETRIES and not(gone) and not(restOver)
    val f1 = if (f0.set and f0.tries >= MAX_RETRIES and not(gone) and restOver) { ...f0, tries: 0, rests: f0.rests + 1 } else f0
    if (gone) result(true, false, false, f0)
    else if (rest) result(true, false, true, f0)
    else if (latest == src) result(false, false, false, f1)
    else result(true, true, false, { set: true, tries: (if (f1.set) f1.tries else 0) + 1, at: (if (pos > mark) pos else mark), rests: (if (f1.set) f1.rests else 0) })
  }

  // A reload to the latest signature: resume state from before the first reload.
  action reloadTo(r, wasFailed) = all {
    val here = if (pos > 0) pos else mark
    val carried = if (BUG == "noCarry") { set: true, at: pos } else if (resume.set) resume else { set: true, at: here }
    all {
      src' = latest, loading' = true, failed' = false, playing' = false, pos' = 0,
      resume' = carried,
      failures' = r.failures,
      restOver' = false,
      badReload' = (badReload or not(wasFailed)),
      episodeLoads' = episodeLoads + 1,
      episodeAt' = if (episodeAt >= 0) episodeAt else here,
    },
  }

  // A poll: a new read of the PR (new signatures, or the same from a cache).
  action poll = all {
    latest < MAXSIG,
    latest' = latest + 1, htmlPending' = true,
    expiredUpTo' = expiredUpTo,
    src' = src, loading' = loading, failed' = failed, playing' = playing, intent' = intent, pos' = pos, mark' = mark, resume' = resume,
    failures' = failures, restOver' = restOver, stuck' = stuck, resting' = resting,
    badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt, lostPlace' = lostPlace,
  }

  // The [html] effect: links re-signed in place (not modelled: nothing loads); resting
  // media back to stuck; stuck media refreshed. (resignAll: the video too, in place.)
  action htmlEffect = all {
    htmlPending,
    htmlPending' = false, latest' = latest, expiredUpTo' = expiredUpTo, intent' = intent, mark' = mark, lostPlace' = lostPlace,
    val s = stuck or resting
    val r = refreshR
    if (BUG == "resignAll" and src != latest and not(failed)) all {
      reloadTo({ ...r, failures: failures }, failed), stuck' = stuck, resting' = resting,
    } else if (s and r.reload) all {
      reloadTo(r, failed), stuck' = false, resting' = false,
    } else all {
      stuck' = (s and not(r.handled)), resting' = (if (s) r.resting else resting),
      failures' = (if (s) r.failures else failures),
      src' = src, loading' = loading, failed' = failed, playing' = playing, pos' = pos, resume' = resume,
      restOver' = restOver, badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt,
    },
  }

  // Signatures run out, oldest first.
  action expire = all {
    expiredUpTo < latest,
    expiredUpTo' = expiredUpTo + 1,
    latest' = latest, htmlPending' = htmlPending,
    src' = src, loading' = loading, failed' = failed, playing' = playing, intent' = intent, pos' = pos, mark' = mark, resume' = resume,
    failures' = failures, restOver' = restOver, stuck' = stuck, resting' = resting,
    badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt, lostPlace' = lostPlace,
  }

  // The browser fetches (the load, or the next range while playing), with src's signature.
  action fetch = all {
    loading or playing,
    latest' = latest, expiredUpTo' = expiredUpTo, htmlPending' = htmlPending, intent' = intent, mark' = mark,
    // (GitHub or the network may be down for a while: a fetch with a good signature fails too.)
    nondet down = Set(false, true).oneOf()
    if (live(src, expiredUpTo) and not(down)) all {
      // Loaded: loadedmetadata puts it back where it was, playing if meant to.
      loading' = false, failed' = false, src' = src,
      pos' = if (resume.set) resume.at else pos,
      playing' = intent,
      resume' = { set: false, at: 0 },
      lostPlace' = (lostPlace or (resume.set and episodeAt >= 0 and resume.at < episodeAt)),
      failures' = failures, restOver' = restOver, stuck' = false, resting' = resting,
      badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt,
    } else all {
      // 403: error (the browser's pause comes with it and doesn't count). recover → settle.
      val r = refreshR
      if (r.reload) all {
        reloadTo(r, true), stuck' = stuck, resting' = false, lostPlace' = lostPlace,
      } else all {
        src' = src, loading' = false, failed' = true, playing' = false, pos' = pos, resume' = resume,
        failures' = r.failures, restOver' = restOver,
        stuck' = (stuck or not(r.handled)), resting' = r.resting,
        badReload' = badReload, episodeLoads' = episodeLoads, lostPlace' = lostPlace,
        episodeAt' = if (episodeAt >= 0) episodeAt else (if (pos > 0) pos else mark),
      },
    },
  }

  // It plays on: timeupdate. Past where it failed: the episode is over.
  action tick = all {
    playing, not(loading), pos < LEN,
    pos' = pos + 1, mark' = pos + 1,
    val over = failures.set and pos + 1 > failures.at + 1
    all {
      failures' = if (over or pos + 1 == LEN) { set: false, tries: 0, at: 0, rests: 0 } else failures,
      episodeLoads' = if (over or pos + 1 == LEN) 0 else episodeLoads,
      episodeAt' = if (over or pos + 1 == LEN) -1 else episodeAt,
      playing' = (pos + 1 < LEN),
    },
    latest' = latest, expiredUpTo' = expiredUpTo, htmlPending' = htmlPending,
    src' = src, loading' = loading, failed' = failed, intent' = intent, resume' = resume,
    restOver' = restOver, stuck' = stuck, resting' = resting, badReload' = badReload, lostPlace' = lostPlace,
  }

  // The user plays or pauses (play/pause events set what it's meant to do).
  action user = all {
    nondet play = Set(true, false).oneOf()
    all {
      intent' = play,
      playing' = (play and not(loading) and not(failed) and pos < LEN),
    },
    latest' = latest, expiredUpTo' = expiredUpTo, htmlPending' = htmlPending,
    src' = src, loading' = loading, failed' = failed, pos' = pos, mark' = mark, resume' = resume,
    failures' = failures, restOver' = restOver, stuck' = stuck, resting' = resting,
    badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt, lostPlace' = lostPlace,
  }

  // Two minutes pass since the last try.
  action rest = all {
    exhausted, not(restOver),
    restOver' = true,
    latest' = latest, expiredUpTo' = expiredUpTo, htmlPending' = htmlPending,
    src' = src, loading' = loading, failed' = failed, playing' = playing, intent' = intent, pos' = pos, mark' = mark, resume' = resume,
    failures' = failures, stuck' = stuck, resting' = resting,
    badReload' = badReload, episodeLoads' = episodeLoads, episodeAt' = episodeAt, lostPlace' = lostPlace,
  }

  // A failed element loads after all with the signature it has (still good): the browser
  // picks another srcset candidate, or the network came back and the user clicks play.
  // load/loadeddata: no longer stuck, its failures behind it; and (fixed) no longer resting.
  action loadsAnyway = all {
    failed, not(loading), live(src, expiredUpTo),
    failed' = false, loading' = false, playing' = (intent and pos < LEN),
    stuck' = false,
    resting' = if (BUG == "keepsResting") resting else false,
    failures' = { set: false, tries: 0, at: 0, rests: 0 },
    episodeLoads' = 0, episodeAt' = -1,
    latest' = latest, expiredUpTo' = expiredUpTo, htmlPending' = htmlPending,
    // (A video's loadedmetadata: the resume handler puts it back where it was.)
    src' = src, intent' = intent, pos' = (if (resume.set) resume.at else pos), mark' = mark, resume' = { set: false, at: 0 },
    restOver' = restOver, badReload' = badReload, lostPlace' = lostPlace,
  }

  action step = any { poll, htmlEffect, expire, fetch, tick, user, rest, loadsAnyway }
}

module fixed {
  import media(BUG = "none").*
}

module resignAll {
  import media(BUG = "resignAll").*
}

module keepsResting {
  import media(BUG = "keepsResting").*
}

module noCarry {
  import media(BUG = "noCarry").*
}
