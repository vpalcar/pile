// Model of a local PR draft's lifecycle: written in `pile review`, turned into a PR by
// `pile submit` (packages/cli/src/utils/drafts.ts, draft-upload.ts, commands/submit.tsx,
// commands/sync.tsx; the editor: packages/review-web/src/components/DraftEditor.tsx).
//
// Text: the title and description together are one text; every edit makes a new version
// (its parent is the version it was typed over), and a version refers to some of the
// draft's files. Two tabs edit the draft: each autosaves its text with the rev it last
// saw (`base`); a tab brought back with nothing unsaved loads what's on disk. Files go up
// one at a time per tab: the server has the file ("lands") before the tab hears so and
// puts the reference in its text; a tab can close in between (an orphan file).
//
// `pile submit` reads the draft, checks gh (if the draft shows files), opens the PR
// without the files (or queues the create when GitHub can't be reached), uploads the
// files with gh (which can fail or be cut off), reads the PR back (GitHub can still
// answer with the description from before), and deletes the draft. A later submit
// finishes a PR whose upload didn't complete; `pile sync` opens a queued PR and then
// finishes it from the draft as it is by then. --body (a flag) replaces the text.
//
// Spec:
//   deleteSafe: the draft is deleted only when the PR has its text and every file.
//   noLoss:     no text a user typed is lost, and no file added to the draft is lost:
//               the latest version of every edit is in an open tab, on disk, on the PR or
//               in the queue, unless the user threw it away (closing a tab with unsaved
//               text after the browser asked, picking the other tab's version, removing
//               a file); every file added is in the draft or on the PR unless removed.
//
//   quint run    docs/models/draft_submit.qnt --main=fixed --invariant=safe --max-steps=25 --max-samples=50000
//   quint verify docs/models/draft_submit.qnt --main=fixed --invariant=safe --max-steps=12   (Apalache; Java 21+)
// Each variant without one of the code's guards must fail:
//   quint run    docs/models/draft_submit.qnt --main=noBase        --invariant=safe --max-steps=25 --max-samples=50000
//   quint run    docs/models/draft_submit.qnt --main=blindDelete   --invariant=safe --max-steps=25 --max-samples=50000
//   quint run    docs/models/draft_submit.qnt --main=queueDeletes  --invariant=safe --max-steps=25 --max-samples=50000
//   quint run    docs/models/draft_submit.qnt --main=staleReadBack --invariant=safe --max-steps=25 --max-samples=50000
//   quint run    docs/models/draft_submit.qnt --main=reusedRevs    --invariant=safe --max-steps=25 --max-samples=50000
//   quint run    docs/models/draft_submit.qnt --main=unusedFiles   --invariant=safe --max-steps=25 --max-samples=50000
module draft {
  // The code's guards (each off in one buggy variant).
  const CHECK_BASE: bool    // a save names the rev it follows; one over an unseen save is refused (409)
  const UNIQUE_REVS: bool   // revs are never reused, even after the draft is deleted (the first fix counted from 0)
  const CONDITIONAL: bool   // the draft is deleted only if it is still what the PR was made from
  const KEEP_QUEUED: bool   // a queued (offline) PR keeps its draft until pile sync has finished it
  const LAG_CHECK: bool     // a read-back still showing the description from before is read again
  const UNUSED_RULE: bool   // a file the description doesn't show keeps the draft

  pure val TABS = Set(1, 2)
  pure val MAXV = 7   // text versions 1..MAXV-1 (0: empty)
  pure val MAXF = 3   // files 0..MAXF-1
  pure val FLAG = -1  // the text --body put on the PR

  type Tab = { open: bool, text: int, base: int, dirty: bool, conflict: bool, up: int, landed: bool }

  // Text versions.
  var nextV: int
  var parent: int -> int
  var refs: int -> Set[int]
  var nextFile: int
  // The tabs.
  var tabs: int -> Tab
  // .pile/drafts/<branch>: the saved text and its rev, the files, the submit marker.
  var dExists: bool
  var dSaved: bool   // draft.json is there (its rev is dRev)
  var dText: int
  var dRev: int
  var revs: int      // revs handed out so far
  var dFiles: Set[int]
  var mark: bool
  var markText: int
  var markSent: int  // gh uploaded this draft text to the PR (-3: not yet): only the read back is left
  // GitHub.
  var prExists: bool
  var prText: int
  var prFiles: Set[int]
  var online: bool
  var ghOK: bool
  // The offline queue's create (text; -2: none).
  var qText: int
  // pile submit / pile sync in progress: "idle" | "create" | "upload" | "readback" | "finish" | "queued"
  var phase: str
  var sText: int
  var sFiles: Set[int]
  var sUsed: Set[int]
  var sFlag: bool
  var sPrev: int
  // Ghosts: what the user threw away on purpose, every file added, and a bad delete.
  var discarded: Set[int]
  var removed: Set[int]
  var added: Set[int]
  var badDelete: bool

  def used(text: int, files: Set[int]): Set[int] = refs.get(text).intersect(files)

  // ---- invariants -----------------------------------------------------------------
  def held(v: int): bool =
    TABS.exists(t => tabs.get(t).open and tabs.get(t).text == v)
      or (dExists and dText == v) or (prExists and prText == v) or qText == v
  // (Constant ranges, for Apalache: versions not made yet don't count.)
  def leaf(v: int): bool = 1.to(MAXV - 1).forall(w => w >= nextV or parent.get(w) != v)
  val textsKept = 1.to(MAXV - 1).forall(v => (v < nextV and leaf(v) and not(discarded.contains(v))) implies held(v))
  val filesKept = added.forall(f => removed.contains(f) or dFiles.contains(f) or prFiles.contains(f))
  val noLoss = textsKept and filesKept
  val deleteSafe = not(badDelete)
  val safe = deleteSafe and noLoss

  // ---- helpers ----------------------------------------------------------------------
  def setTab(t: int, tab: Tab): int -> Tab = tabs.set(t, tab)
  action keepTexts = all { nextV' = nextV, parent' = parent, refs' = refs }
  action keepDisk = all { dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles, mark' = mark, markText' = markText, markSent' = markSent }
  action keepGitHub = all { prExists' = prExists, prText' = prText, prFiles' = prFiles, online' = online, ghOK' = ghOK, qText' = qText }
  action keepSubmit = all { phase' = phase, sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag, sPrev' = sPrev }
  action keepGhosts = all { discarded' = discarded, removed' = removed, added' = added, badDelete' = badDelete }

  // Deletes the draft, noting whether the PR had all of it.
  val prHasDraft = prExists and prText == dText and dFiles.subseteq(prFiles)
  action deleteDraft = all {
    badDelete' = if (prHasDraft) badDelete else true,
    dExists' = false, dSaved' = false, dText' = 0, dRev' = if (UNIQUE_REVS) dRev else 0, revs' = if (UNIQUE_REVS) revs else 0,
    dFiles' = Set(), mark' = false, markText' = markText, markSent' = -3,
    discarded' = discarded, removed' = removed, added' = added,
  }

  action init = all {
    nextV' = 1, parent' = 0.to(MAXV).mapBy(v => 0), refs' = 0.to(MAXV).mapBy(v => Set()), nextFile' = 0,
    tabs' = TABS.mapBy(t => { open: true, text: 0, base: 0, dirty: false, conflict: false, up: -1, landed: false }),
    dExists' = false, dSaved' = false, dText' = 0, dRev' = 0, revs' = 0, dFiles' = Set(), mark' = false, markText' = 0, markSent' = -3,
    prExists' = false, prText' = 0, prFiles' = Set(), online' = true, nondet g = Set(true, false).oneOf() ghOK' = g, qText' = -2,
    phase' = "idle", sText' = 0, sFiles' = Set(), sUsed' = Set(), sFlag' = false, sPrev' = 0,
    discarded' = Set(), removed' = Set(), added' = Set(), badDelete' = false,
  }

  // ---- the editor -------------------------------------------------------------------
  // Typing: a new version over the tab's text, showing the same files.
  action typeText(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, not(tab.conflict), nextV < MAXV,
      nextV' = nextV + 1, parent' = parent.set(nextV, tab.text), refs' = refs.set(nextV, refs.get(tab.text)),
      tabs' = setTab(t, { ...tab, text: nextV, dirty: true }),
      nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // Autosave (PUT /draft with base). A draft deleted since (rev 0) takes it.
  action save(t: int): bool = {
    val tab = tabs.get(t)
    val refused = CHECK_BASE and dSaved and tab.base != dRev and dText != tab.text
    all {
      tab.open, tab.dirty, not(tab.conflict),
      if (refused) all {
        tabs' = setTab(t, { ...tab, conflict: true }), keepDisk,
      } else all {
        tabs' = setTab(t, { ...tab, base: revs + 1, dirty: false }),
        dExists' = true, dSaved' = true, dText' = tab.text, dRev' = revs + 1, revs' = revs + 1, dFiles' = dFiles, mark' = mark, markText' = markText, markSent' = markSent,
      },
      keepTexts, nextFile' = nextFile, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // The tab comes back to the front with nothing unsaved: it shows what's on disk.
  action refresh(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, not(tab.dirty), not(tab.conflict), tab.up == -1,
      tabs' = setTab(t, { ...tab, text: if (dExists) dText else 0, base: if (dSaved) dRev else 0 }),
      keepTexts, nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // The conflict, settled by the user: load the other version (this tab's is thrown away)...
  action loadTheirs(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, tab.conflict,
      tabs' = setTab(t, { ...tab, text: if (dExists) dText else 0, base: if (dSaved) dRev else 0, dirty: false, conflict: false }),
      discarded' = discarded.union(Set(tab.text)), removed' = removed, added' = added, badDelete' = badDelete,
      keepTexts, nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit,
    }
  }

  // ...or keep this one: the nextV save goes over the other (thrown away).
  action keepMine(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, tab.conflict,
      tabs' = setTab(t, { ...tab, base: dRev, conflict: false }),
      discarded' = discarded.union(Set(dText)), removed' = removed, added' = added, badDelete' = badDelete,
      keepTexts, nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit,
    }
  }

  // Closing the tab. With something unsaved (text, a refused save, a file going up) the
  // browser asks first, and the user says leave: that text is thrown away.
  action close(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open,
      tabs' = setTab(t, { ...tab, open: false, up: -1, landed: false, dirty: false, conflict: false }),
      discarded' = if (tab.dirty or tab.conflict) discarded.union(Set(tab.text)) else discarded,
      removed' = removed, added' = added, badDelete' = badDelete,
      keepTexts, nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit,
    }
  }

  action reopen(t: int): bool = {
    val tab = tabs.get(t)
    all {
      not(tab.open),
      tabs' = setTab(t, { open: true, text: if (dExists) dText else 0, base: if (dSaved) dRev else 0, dirty: false, conflict: false, up: -1, landed: false }),
      keepTexts, nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // A file is pasted or dropped: it starts going up (under a name no one lists yet).
  action startUpload(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, tab.up == -1, nextFile < MAXF,
      tabs' = setTab(t, { ...tab, up: nextFile, landed: false }), nextFile' = nextFile + 1,
      keepTexts, keepDisk, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // The whole file is in: it's one of the draft's files.
  action uploadLands(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, tab.up != -1, not(tab.landed),
      tabs' = setTab(t, { ...tab, landed: true }),
      dExists' = true, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles.union(Set(tab.up)), mark' = mark, markText' = markText, markSent' = markSent,
      added' = added.union(Set(tab.up)), discarded' = discarded, removed' = removed, badDelete' = badDelete,
      keepTexts, nextFile' = nextFile, keepGitHub, keepSubmit,
    }
  }

  // The tab hears so: the reference goes into its text.
  action uploadShown(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, tab.landed, nextV < MAXV,
      nextV' = nextV + 1, parent' = parent.set(nextV, tab.text), refs' = refs.set(nextV, refs.get(tab.text).union(Set(tab.up))),
      tabs' = setTab(t, { ...tab, text: nextV, dirty: true, up: -1, landed: false }),
      nextFile' = nextFile, keepDisk, keepGitHub, keepSubmit, keepGhosts,
    }
  }

  // The file's remove button: gone from the draft, and its reference from the text.
  action removeFile(t: int): bool = {
    val tab = tabs.get(t)
    all {
      tab.open, not(tab.conflict), nextV < MAXV, dFiles != Set(),
      nondet f = dFiles.oneOf()
      all {
        dFiles' = dFiles.exclude(Set(f)), dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, mark' = mark, markText' = markText, markSent' = markSent,
        nextV' = nextV + 1, parent' = parent.set(nextV, tab.text), refs' = refs.set(nextV, refs.get(tab.text).exclude(Set(f))),
        tabs' = setTab(t, { ...tab, text: nextV, dirty: true }),
        removed' = removed.union(Set(f)), discarded' = discarded, added' = added, badDelete' = badDelete,
      },
      nextFile' = nextFile, keepGitHub, keepSubmit,
    }
  }

  // ---- pile submit ----------------------------------------------------------------------
  // Reads the draft (contentFor) and checks gh when it shows files; stops, draft whole, without it.
  action submitRead = all {
    phase == "idle", dExists, not(prExists), qText == -2,
    nondet flag = Set(true, false).oneOf()
    val u = if (flag) Set() else used(dText, dFiles)
    all {
      phase' = if (u != Set() and not(ghOK)) "idle" else "create",
      sText' = dText, sFiles' = dFiles, sUsed' = u, sFlag' = flag, sPrev' = sPrev,
    },
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepDisk, keepGitHub, keepGhosts,
  }

  // Opens the PR without the files, and notes it in the draft; offline, queues the create.
  action submitCreate = all {
    phase == "create",
    if (online) all {
      prExists' = true, prText' = if (sFlag) FLAG else sText, prFiles' = Set(), qText' = qText,
      mark' = not(sFlag), markText' = if (sFlag) FLAG else sText, markSent' = -3,
      dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles,
      phase' = if (sFlag) "finish" else "upload", discarded' = discarded, removed' = removed, added' = added, badDelete' = badDelete,
    } else if (KEEP_QUEUED or sFlag or sFiles != Set()) all {
      prExists' = false, prText' = prText, prFiles' = prFiles, qText' = if (sFlag) FLAG else sText,
      keepDisk, phase' = "queued", discarded' = discarded, removed' = removed, added' = added, badDelete' = badDelete,
    } else all {
      // (The old code: a queued text-only draft was deleted right away.)
      prExists' = false, prText' = prText, prFiles' = prFiles, qText' = sText,
      deleteDraft, phase' = "queued",
    },
    online' = online, ghOK' = ghOK,
    sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag, sPrev' = sPrev,
    keepTexts, nextFile' = nextFile, tabs' = tabs,
  }

  // gh pr edit --attach: the PR gets the text and the files; or it fails or is cut off
  // (the draft and its note stay, for the nextV submit).
  action submitUpload = all {
    phase == "upload",
    nondet ok = Set(true, false).oneOf()
    if (ok and online and ghOK) all {
      prText' = sText, prFiles' = prFiles.union(sUsed), sPrev' = prText, phase' = "readback", markSent' = if (mark) sText else markSent,
    } else all {
      prText' = prText, prFiles' = prFiles, sPrev' = sPrev, phase' = "idle", markSent' = markSent,
    },
    prExists' = prExists, online' = online, ghOK' = ghOK, qText' = qText,
    sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag,
    dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles, mark' = mark, markText' = markText,
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepGhosts,
  }

  // The PR read back (to turn video links into players). It can still be the one from before.
  action submitReadBack = all {
    phase == "readback",
    nondet stale = Set(true, false).oneOf()
    if (stale and LAG_CHECK) all {
      // Read again, or give up: the draft stays.
      nondet retry = Set(true, false).oneOf()
      all { phase' = if (retry) "readback" else "idle", prText' = prText, prFiles' = prFiles },
    } else if (stale) all {
      // (Without the check: the stale description, "fixed", goes back over the upload.)
      phase' = "finish", prText' = sPrev, prFiles' = Set(),
    } else all { phase' = "finish", prText' = prText, prFiles' = prFiles },
    prExists' = prExists, online' = online, ghOK' = ghOK, qText' = qText,
    sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag, sPrev' = sPrev,
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepDisk, keepGhosts,
  }

  // finishDraft: kept if a flag replaced it or a file isn't shown; deleted if still the
  // version the PR was made from (removeIfUnchanged).
  action submitFinish = all {
    phase == "finish",
    val keep = sFlag or (UNUSED_RULE and sFiles != sUsed)
    val same = dExists and dText == sText and dFiles == sFiles
    if (not(keep) and (same or not(CONDITIONAL))) deleteDraft
    else all {
      dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles, markText' = markText, markSent' = markSent,
      mark' = false, // (what the PR takes from the draft is on it: nothing left to finish)
      keepGhosts,
    },
    phase' = "idle",
    sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag, sPrev' = sPrev,
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepGitHub,
  }

  // A later pile submit (resumeDraft): the PR pile opened still says what it was opened with.
  // Once gh has uploaded (markSent), the PR says gh's rewrite: only the read back is left,
  // and only while the draft still says what was uploaded.
  action submitResume = all {
    phase == "idle", prExists, mark, dExists,
    val u = used(dText, dFiles)
    val uploaded = markSent != -3 and dText == markSent
    all {
      prText == markText or uploaded,
      phase' = if (uploaded) "readback" else if (u != Set() and not(ghOK)) "idle" else "upload",
      sText' = dText, sFiles' = dFiles, sUsed' = u, sFlag' = false, sPrev' = if (uploaded) markText else sPrev,
    },
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepDisk, keepGitHub, keepGhosts,
  }

  // pile sync, online: opens the queued PR, then finishes it from the draft as it is now.
  action syncReplay = all {
    phase == "queued", online,
    prExists' = true, prText' = qText, prFiles' = Set(), qText' = -2, online' = online, ghOK' = ghOK,
    if (qText == FLAG or not(dExists)) all {
      phase' = "idle", keepDisk, sText' = sText, sFiles' = sFiles, sUsed' = sUsed, sFlag' = sFlag, sPrev' = sPrev,
    } else all {
      phase' = "upload", mark' = true, markText' = qText, markSent' = -3,
      dExists' = dExists, dSaved' = dSaved, dText' = dText, dRev' = dRev, revs' = revs, dFiles' = dFiles,
      sText' = dText, sFiles' = dFiles, sUsed' = used(dText, dFiles), sFlag' = false, sPrev' = sPrev,
    },
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepGhosts,
  }

  // The network comes and goes; gh gets installed or taken off the PATH.
  action environment = all {
    nondet o = Set(true, false).oneOf()
    nondet g = Set(true, false).oneOf()
    all { online' = o, ghOK' = g },
    prExists' = prExists, prText' = prText, prFiles' = prFiles, qText' = qText,
    keepTexts, nextFile' = nextFile, tabs' = tabs, keepDisk, keepSubmit, keepGhosts,
  }

  action step = any {
    nondet t = TABS.oneOf()
    any { typeText(t), save(t), refresh(t), loadTheirs(t), keepMine(t), close(t), reopen(t), startUpload(t), uploadLands(t), uploadShown(t), removeFile(t) },
    submitRead, submitCreate, submitUpload, submitReadBack, submitFinish, submitResume, syncReplay, environment,
  }
}

module fixed {
  import draft(CHECK_BASE = true, UNIQUE_REVS = true, CONDITIONAL = true, KEEP_QUEUED = true, LAG_CHECK = true, UNUSED_RULE = true).*
}
// A save over another tab's, unseen (no base rev).
module noBase {
  import draft(CHECK_BASE = false, UNIQUE_REVS = true, CONDITIONAL = true, KEEP_QUEUED = true, LAG_CHECK = true, UNUSED_RULE = true).*
}
// The draft deleted after the PR was made, whatever was typed meanwhile.
module blindDelete {
  import draft(CHECK_BASE = true, UNIQUE_REVS = true, CONDITIONAL = false, KEEP_QUEUED = true, LAG_CHECK = true, UNUSED_RULE = true).*
}
// A queued (offline) PR's draft deleted before the PR exists.
module queueDeletes {
  import draft(CHECK_BASE = true, UNIQUE_REVS = true, CONDITIONAL = true, KEEP_QUEUED = false, LAG_CHECK = true, UNUSED_RULE = true).*
}
// A stale read-back "fixed" and written over the upload.
module staleReadBack {
  import draft(CHECK_BASE = true, UNIQUE_REVS = true, CONDITIONAL = true, KEEP_QUEUED = true, LAG_CHECK = false, UNUSED_RULE = true).*
}
// A file the description doesn't show deleted with the draft.
// Revs counted from 0 again after a delete: a tab from before can match the new draft's rev.
module reusedRevs {
  import draft(CHECK_BASE = true, UNIQUE_REVS = false, CONDITIONAL = true, KEEP_QUEUED = true, LAG_CHECK = true, UNUSED_RULE = true).*
}
module unusedFiles {
  import draft(CHECK_BASE = true, UNIQUE_REVS = true, CONDITIONAL = true, KEEP_QUEUED = true, LAG_CHECK = true, UNUSED_RULE = false).*
}
