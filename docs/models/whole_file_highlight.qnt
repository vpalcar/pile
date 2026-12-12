// Model of whole-file syntax highlighting in the review page's diffs
// (packages/review-web/src/components/FileDiff.tsx: DiffBody's effects, readWholeFile,
// highlightFrom1; the server's service.file(…, forHighlight)).
//
// One file of one PR. The PR's head moves (pushes); each head has the file's patch and
// its blob (file.sha). A push may leave the patch alone (a push to another file), keep
// it with another blob (the base moved under it), or bring a new patch.
//
// The component, as React runs it: a render shows the current props with the state as it
// is; the effects run later (after paint), in declaration order, each with the values of
// that render (closures) and only when its deps changed; their setStates land together
// afterwards. Async work (the whole-file reads, the wait timer, a highlight, an expand's
// read) completes at any later point, and a cancelled one is dropped when it completes;
// a highlight of one chunk completes in microtasks, so possibly before the next effects
// run (before a re-render can cancel it).
//
//   W (whole files): on (patch, head): waited := none; read the head file (and the base's
//     at the merge base), keyed by head; a timer that gives up waiting after 500 ms.
//   F (file.sha):    revealed context is let go.
//   T (tokens):      on (patch, revealed, wholeNow, waited), once waited for this patch:
//     tokens from line 1 of the revealed file (if it agrees with the patch), else of
//     wholeNow, else hunk by hunk (which needs no context and is right for any blob).
//   R (patch):       tokens := none (the code before the fix).
//
// Spec (`safe`): the tokens painted for a line were computed for the patch shown, and,
// if computed from a whole file (context from line 1), from the blob shown: no stale
// tokens after a push, whichever way it went.
//
// The fixed variant keys tokens and revealed context by (patch, file.sha) they belong to,
// and shows either only when that is the current one. The buggy variant is the code as
// merged in #72: tokens show wherever their text matches the line (Code's check), and
// revealed context is let go only once F has run.
//
//   quint run    docs/models/whole_file_highlight.qnt --main=fixed --invariant=safe --max-steps=16 --max-samples=50000
//   quint verify docs/models/whole_file_highlight.qnt --main=fixed --invariant=safe --max-steps=10   (Apalache; Java 21+)
// Must fail:
//   quint run    docs/models/whole_file_highlight.qnt --main=buggy --invariant=safe --max-steps=16 --max-samples=50000
module highlight {
  const KEYED: bool
  pure val MAXG = 3 // heads after the first
  pure val NONE = -1

  // The PR: per head (gen), the file's patch and blob.
  var patchOf: List[int]
  var blobOf: List[int]
  var gen: int

  // DiffBody's state.
  var waited: int // the patch waited for (NONE: still waiting)
  var waitedGen: int // and the head (fixed: the wait is for (patch, head), as wholeNow is)
  var whole: { set: bool, patch: int, gen: int }
  var revealed: { set: bool, blob: int } // fileLines (and, fixed, the file.sha they're of)
  var tokens: { set: bool, patch: int, blob: int, src: str, srcBlob: int }

  // Effects: the deps each last ran with, and the current run of W and T (older runs are
  // cancelled).
  var wDeps: { patch: int, gen: int }
  var fDeps: int
  var tDeps: { patch: int, rev: int, wn: int, waited: int }
  var rDeps: int
  var wEff: int
  var tEff: int

  // Async work in flight.
  var reads: Set[{ eff: int, gen: int, patch: int }]
  var timers: Set[{ eff: int, patch: int, gen: int }]
  // Ghost: a hunk-by-hunk pass started before this head's whole files were read or waited for.
  var earlyHunk: bool
  var jobs: Set[{ eff: int, patch: int, blob: int, src: str, srcBlob: int }]
  var expands: Set[int] // heads an expand's read was asked at

  val curPatch = patchOf[gen]
  val curBlob = blobOf[gen]
  // wholeNow: the whole files read for this patch and head.
  val wn = if (whole.set and whole.patch == curPatch and whole.gen == gen) whole.gen else NONE
  // The revealed context the render uses.
  val revNow = if (not(revealed.set)) NONE else if (KEYED and revealed.blob != curBlob) NONE else revealed.blob

  // What's painted. Code shows a line's tokens when their text is the line's. With
  // another patch some lines still read the same (a closing brace, a blank-ish line):
  // taken as shown. Keyed: only for the (patch, file.sha) they were computed for.
  val shown = tokens.set and (if (KEYED) tokens.patch == curPatch and tokens.blob == curBlob else true)

  val safe = shown implies (tokens.patch == curPatch and (tokens.src == "hunk" or tokens.srcBlob == curBlob))
  // (Revealed context, when shown, is the current file's: its lines are what the gaps show.)
  val revealedSafe = revNow != NONE implies revNow == curBlob or not(KEYED)
  // No hunk-by-hunk pass before this head's whole files are read or given up on (it would
  // color a hunk that starts in a docstring wrongly, over right colors, until they come).
  val waitsForHead = not(earlyHunk)
  // Witnesses (each must be violated in `fixed`: these states are reached).
  val neverWholeAfterPush = not(shown and tokens.src == "whole" and gen > 0 and revNow != NONE)
  val neverHunkShown = not(shown and tokens.src == "hunk")
  val all_safe = safe and revealedSafe and waitsForHead

  action init = all {
    patchOf' = [0], blobOf' = [0], gen' = 0,
    waited' = NONE, waitedGen' = NONE, earlyHunk' = false,
    whole' = { set: false, patch: NONE, gen: NONE },
    revealed' = { set: false, blob: NONE },
    tokens' = { set: false, patch: NONE, blob: NONE, src: "", srcBlob: NONE },
    // (Mounted: no effect has run.)
    wDeps' = { patch: NONE, gen: NONE }, fDeps' = NONE, tDeps' = { patch: NONE, rev: -2, wn: -2, waited: -2 }, rDeps' = NONE,
    wEff' = 0, tEff' = 0,
    reads' = Set(), timers' = Set(), jobs' = Set(), expands' = Set(),
  }

  action keepPr = all { patchOf' = patchOf, blobOf' = blobOf, gen' = gen }
  action keepEffects = all { wDeps' = wDeps, fDeps' = fDeps, tDeps' = tDeps, rDeps' = rDeps, wEff' = wEff, tEff' = tEff }

  // A push: another head, with the same or another patch and blob.
  action push = all {
    gen < MAXG,
    nondet samePatch = Set(true, false).oneOf()
    nondet sameBlob = Set(true, false).oneOf()
    all {
      patchOf' = patchOf.append(if (samePatch) curPatch else gen + 1),
      blobOf' = blobOf.append(if (sameBlob) curBlob else gen + 1),
      gen' = gen + 1,
    },
    waited' = waited, waitedGen' = waitedGen, earlyHunk' = earlyHunk, whole' = whole, revealed' = revealed, tokens' = tokens,
    keepEffects, reads' = reads, timers' = timers, jobs' = jobs, expands' = expands,
  }

  // The effects of the last render, in order, with that render's values.
  val wDue = wDeps != { patch: curPatch, gen: gen }
  val fDue = fDeps != curBlob
  // Done waiting for what's shown: #72 compared the hunks only (a push that keeps the
  // patch counted as waited for); fixed, the patch and the head.
  val waitedNow = waited == curPatch and (not(KEYED) or waitedGen == gen)
  val waitedDep = if (KEYED) (if (waitedNow) 1 else 0) else waited
  val tDue = tDeps != { patch: curPatch, rev: revNow, wn: wn, waited: waitedDep }
  val rDue = not(KEYED) and rDeps != curPatch

  // Every effect has run for what's rendered: not just the frame before them.
  val settled = not(wDue or fDue or tDue or rDue)
  val settledSafe = settled implies all_safe

  action effects = all {
    wDue or fDue or tDue or rDue,
    // T's source, from this render: the revealed file if it agrees with the patch (the
    // current blob's does; another blob's may too, where it differs only elsewhere), else
    // wholeNow's head file, else hunk by hunk. (A whole highlight the highlighter can't
    // do falls back to hunk by hunk too.)
    nondet agrees = Set(true, false).oneOf()
    nondet highlighterOk = Set(true, false).oneOf()
    val revSrc = if (revNow != NONE and (revNow == curBlob or agrees)) revNow else NONE
    val src = if (not(highlighterOk)) "hunk" else if (revSrc != NONE) "whole" else if (wn != NONE) "whole" else "hunk"
    val srcBlob = if (src == "hunk") NONE else if (revSrc != NONE) revSrc else blobOf[wn]
    val tStarts = tDue and waitedNow
    all {
      keepPr,
      wDeps' = { patch: curPatch, gen: gen }, fDeps' = curBlob, tDeps' = { patch: curPatch, rev: revNow, wn: wn, waited: waitedDep }, rDeps' = curPatch,
      wEff' = if (wDue) wEff + 1 else wEff,
      tEff' = if (tDue) tEff + 1 else tEff,
      waited' = if (wDue) NONE else waited,
      waitedGen' = if (wDue) NONE else waitedGen,
      earlyHunk' = (earlyHunk or (tStarts and src == "hunk" and highlighterOk and waitedGen != gen)),
      reads' = if (wDue) reads.union(Set({ eff: wEff + 1, gen: gen, patch: curPatch })) else reads,
      timers' = if (wDue) timers.union(Set({ eff: wEff + 1, patch: curPatch, gen: gen })) else timers,
      whole' = whole,
      revealed' = if (fDue) { set: false, blob: NONE } else revealed,
      jobs' = if (tStarts) jobs.union(Set({ eff: tEff + 1, patch: curPatch, blob: curBlob, src: src, srcBlob: srcBlob })) else jobs,
      tokens' = if (rDue) { set: false, patch: NONE, blob: NONE, src: "", srcBlob: NONE } else tokens,
      expands' = expands,
    },
  }

  // A whole-file read resolves (agreeing with the patch it was read for, or not: none).
  action readDone = all {
    reads != Set(),
    nondet r = reads.oneOf()
    nondet usable = Set(true, false).oneOf()
    val live = r.eff == wEff
    all {
      reads' = reads.exclude(Set(r)),
      whole' = if (live and usable) { set: true, patch: r.patch, gen: r.gen } else whole,
      waited' = if (live) r.patch else waited,
      waitedGen' = if (live) r.gen else waitedGen, earlyHunk' = earlyHunk,
      keepPr, keepEffects, revealed' = revealed, tokens' = tokens, timers' = timers, jobs' = jobs, expands' = expands,
    },
  }

  // The wait gives up.
  action timerFires = all {
    timers != Set(),
    nondet t = timers.oneOf()
    all {
      timers' = timers.exclude(Set(t)),
      waited' = if (t.eff == wEff) t.patch else waited,
      waitedGen' = if (t.eff == wEff) t.gen else waitedGen, earlyHunk' = earlyHunk,
      keepPr, keepEffects, reads' = reads, whole' = whole, revealed' = revealed, tokens' = tokens, jobs' = jobs, expands' = expands,
    },
  }

  // A highlight completes (from line 1, chunk by chunk, or hunk by hunk).
  action jobDone = all {
    jobs != Set(),
    nondet j = jobs.oneOf()
    all {
      jobs' = jobs.exclude(Set(j)),
      tokens' = if (j.eff == tEff) { set: true, patch: j.patch, blob: j.blob, src: j.src, srcBlob: j.srcBlob } else tokens,
      keepPr, keepEffects, reads' = reads, whole' = whole, waited' = waited, waitedGen' = waitedGen, earlyHunk' = earlyHunk, revealed' = revealed, timers' = timers, expands' = expands,
    },
  }

  // "Show more lines": the head file read for highlighting if there is one, else a read.
  action expand = all {
    not(revealed.set) or revNow == NONE,
    if (wn != NONE) all {
      revealed' = { set: true, blob: blobOf[wn] }, expands' = expands,
    } else all {
      revealed' = revealed, expands' = expands.union(Set(gen)),
    },
    keepPr, keepEffects, reads' = reads, whole' = whole, waited' = waited, waitedGen' = waitedGen, earlyHunk' = earlyHunk, tokens' = tokens, timers' = timers, jobs' = jobs,
  }

  // An expand's read resolves; kept only if the head is still the one asked at.
  action expandDone = all {
    expands != Set(),
    nondet e = expands.oneOf()
    all {
      expands' = expands.exclude(Set(e)),
      revealed' = if (e == gen) { set: true, blob: blobOf[e] } else revealed,
      keepPr, keepEffects, reads' = reads, whole' = whole, waited' = waited, waitedGen' = waitedGen, earlyHunk' = earlyHunk, tokens' = tokens, timers' = timers, jobs' = jobs,
    },
  }

  action step = any { push, effects, readDone, timerFires, jobDone, expand, expandDone }
}

module fixed {
  import highlight(KEYED = true).*
}

module buggy {
  import highlight(KEYED = false).*
}
