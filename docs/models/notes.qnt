// Model of one note for the agent (packages/core/src/notes.ts, the review server's
// /notes routes, `pile notes`, and the review app's notes cache in
// packages/review-web/src/components/Notes.tsx).
//
// Two processes write .pile/notes.json: the review server (for the reviewer in the
// browser) and `pile notes` (for the agent). Each change reads the file, changes the
// note and writes the file back. The reviewer edits the note, replies to it and marks it
// done or open; the agent lists open notes (`pile notes`), replies and marks them done.
// The browser keeps the notes in a cache it polls; a poll reads the file when the server
// gets it and is shown when its answer arrives, so it can carry what the file held
// before a write that finished in between.
//
// Spec:
//   editsPersist     a reviewer's saved edit stays the note's text (nothing undoes it).
//   agentSeesChanges a note the reviewer edited or replied to after the agent last read
//                    it is never closed by the agent: it stays open, so `pile notes`
//                    lists it, until the agent has read the change.
//   noStaleAfterSave once a save has answered, the app never shows the note as it was
//                    before that save.
//
//   quint run    docs/models/notes.qnt --main=fixed --invariant=safe --max-steps=16 --max-samples=50000
//   quint verify docs/models/notes.qnt --main=fixed --invariant=safe --max-steps=18   (Apalache; Java 21+)
// Each variant below drops one part of the fix and must fail:
//   --main=noLock      (read-modify-write without the lock file: lost updates)
//   --main=noSeenCheck (`pile notes done` closes a note changed since the agent read it)
//   --main=noRefresh   (a save doesn't drop the poll on its way and read again)
//   --main=stampNow    (`pile notes` records the file's revision after printing, not the one it printed)
module notes {
  // Reads and writes of notes.json happen as one step under .pile/notes.lock.
  const LOCK: bool
  // `pile notes` records what it showed the agent; `done` on a note changed since is refused (and shows the change).
  const SEEN_CHECK: bool
  // After a save answers, the app cancels any poll on its way and reads again.
  const SETTLE_REFRESH: bool
  // `pile notes` prints, then records as seen the revision it printed (not the one in the file by then).
  const STAMP_SHOWN: bool

  type Note = {
    // How many writes the file has seen (the order of versions; a ghost).
    rev: int,
    body: int,
    done: bool,
    // Closed by the agent (rather than by the reviewer).
    agentDone: bool,
    // Bumped by every reviewer edit and reply: what the agent has to read.
    revision: int,
    // The revision `pile notes` last showed the agent.
    seen: int,
    replies: int,
  }

  var disk: Note

  // The review server's change for the reviewer: idle, sent, read (file read, not yet written), applied (answer on its way).
  var uiOp: str
  var uiPhase: str
  var uiSnap: Note
  var uiResult: int
  var ticket: int

  // `pile notes`: list, done, reply.
  var agentOp: str
  var agentPhase: str
  var agentSnap: Note

  // The browser: the cache's version, the poll (none, requested, read), and the last save's version.
  var cacheRev: int
  var poll: str
  var pollRev: int
  var savedRev: int

  // Ghosts: the text of the reviewer's last saved edit; the newest revision the agent was shown.
  var editBody: int
  var agentRead: int

  val editsPersist = disk.body == editBody
  val agentSeesChanges = (agentRead < disk.revision) implies not(disk.done and disk.agentDone)
  val noStaleAfterSave = cacheRev >= savedRev
  val safe = editsPersist and agentSeesChanges and noStaleAfterSave

  val note0: Note = { rev: 0, body: 0, done: false, agentDone: false, revision: 0, seen: 0, replies: 0 }

  action init = all {
    disk' = note0,
    uiOp' = "none", uiPhase' = "idle", uiSnap' = note0, uiResult' = 0, ticket' = 0,
    agentOp' = "none", agentPhase' = "idle", agentSnap' = note0,
    cacheRev' = 0, poll' = "none", pollRev' = 0, savedRev' = 0,
    editBody' = 0, agentRead' = 0,
  }

  // The reviewer's change, applied to the note as read.
  def reviewerChange(n: Note, op: str, t: int): Note =
    if (op == "edit") n.with("body", t).with("done", false).with("agentDone", false).with("revision", n.revision + 1)
    else if (op == "reply") n.with("replies", n.replies + 1).with("done", false).with("agentDone", false).with("revision", n.revision + 1)
    // toggle done; reopening asks for more, so the agent has to read it
    else n.with("done", not(n.done)).with("agentDone", false).with("revision", if (n.done) n.revision + 1 else n.revision)

  // The agent's change (`done` or `reply`), applied to the note as read.
  def agentChange(n: Note, op: str): Note =
    if (op == "reply") n.with("replies", n.replies + 1)
    // done refused: shows the change instead (its message, if any, kept as a reply)
    else if (SEEN_CHECK and n.seen != n.revision and not(n.done)) n.with("seen", n.revision).with("replies", n.replies + 1)
    else if (n.done) n // already closed (by the reviewer, say): stays as it is
    else n.with("done", true).with("agentDone", true)

  // What the agent is shown by `done`, as read.
  def agentShown(n: Note, op: str): int =
    if (op == "done" and SEEN_CHECK and n.seen != n.revision and not(n.done)) n.revision else agentRead

  // `pile notes` records what it printed (`shown`, read earlier) on the note as it is now.
  def stamp(n: Note, shown: Note): Note =
    if (not(SEEN_CHECK) or shown.done) n
    else n.with("seen", if (STAMP_SHOWN) (if (shown.revision > n.seen) shown.revision else n.seen) else n.revision)

  val bounded = disk.rev < 6 and ticket < 4

  action keepAgent = all { agentOp' = agentOp, agentPhase' = agentPhase, agentSnap' = agentSnap, agentRead' = agentRead }
  action keepUi = all { uiOp' = uiOp, uiPhase' = uiPhase, uiSnap' = uiSnap, uiResult' = uiResult, ticket' = ticket, editBody' = editBody }
  action keepClient = all { cacheRev' = cacheRev, poll' = poll, pollRev' = pollRev, savedRev' = savedRev }

  // --- The reviewer, through the app and the review server.

  action uiSend = all {
    bounded, uiPhase == "idle",
    nondet op = Set("edit", "reply", "toggle").oneOf()
    all {
      uiOp' = op, uiPhase' = "sent", ticket' = ticket + 1,
      uiSnap' = uiSnap, uiResult' = uiResult, editBody' = editBody,
      // (onMutate cancels the poll on its way; it doesn't matter for staleness.)
      disk' = disk, keepAgent, keepClient,
    },
  }

  action uiWrite(from: Note): bool = all {
    disk' = reviewerChange(from, uiOp, ticket).with("rev", disk.rev + 1),
    uiPhase' = "applied", uiResult' = disk.rev + 1,
    editBody' = if (uiOp == "edit") ticket else editBody,
    uiOp' = uiOp, uiSnap' = uiSnap, ticket' = ticket,
    keepAgent, keepClient,
  }

  action uiServerRead = all {
    not(LOCK), uiPhase == "sent",
    uiSnap' = disk, uiPhase' = "read",
    disk' = disk, uiOp' = uiOp, uiResult' = uiResult, ticket' = ticket, editBody' = editBody, keepAgent, keepClient,
  }
  action uiServerWrite = any {
    all { LOCK, uiPhase == "sent", uiWrite(disk) },
    all { not(LOCK), uiPhase == "read", uiWrite(uiSnap) },
  }

  // The answer arrives: the app shows the saved note, and (fixed) reads the list again.
  action uiAnswer = all {
    uiPhase == "applied",
    uiPhase' = "idle",
    cacheRev' = uiResult, savedRev' = uiResult,
    poll' = if (SETTLE_REFRESH) "requested" else poll,
    pollRev' = pollRev,
    disk' = disk, uiOp' = uiOp, uiSnap' = uiSnap, uiResult' = uiResult, ticket' = ticket, editBody' = editBody, keepAgent,
  }

  // --- The agent, through `pile notes`.

  action agentStart = all {
    bounded, agentPhase == "idle",
    nondet op = Set("list", "done", "reply").oneOf()
    all { agentOp' = op, agentPhase' = "sent", agentSnap' = agentSnap, agentRead' = agentRead, disk' = disk, keepUi, keepClient },
  }

  action agentWrite(from: Note): bool = all {
    disk' = agentChange(from, agentOp).with("rev", disk.rev + 1),
    agentRead' = agentShown(from, agentOp),
    agentPhase' = "idle", agentOp' = agentOp, agentSnap' = agentSnap,
    keepUi, keepClient,
  }

  // The file is read: for `pile notes`, that is what it prints (always a step of its
  // own: it records what it printed afterwards, under the lock).
  action agentRead_ = all {
    agentPhase == "sent", not(LOCK) or agentOp == "list",
    agentSnap' = disk, agentPhase' = "read",
    agentRead' = if (agentOp == "list" and not(disk.done)) disk.revision else agentRead,
    agentOp' = agentOp, disk' = disk, keepUi, keepClient,
  }
  action agentStamp(from: Note): bool = all {
    disk' = stamp(from, agentSnap).with("rev", disk.rev + 1),
    agentPhase' = "idle", agentOp' = agentOp, agentSnap' = agentSnap, agentRead' = agentRead,
    keepUi, keepClient,
  }
  action agentFinish = any {
    all { agentOp == "list", agentPhase == "read", agentStamp(if (LOCK) disk else agentSnap) },
    all { agentOp != "list", LOCK, agentPhase == "sent", agentWrite(disk) },
    all { agentOp != "list", not(LOCK), agentPhase == "read", agentWrite(agentSnap) },
  }

  // --- The app's poll (every 4s, and after a save when fixed).

  action pollStart = all {
    poll == "none",
    poll' = "requested", cacheRev' = cacheRev, pollRev' = pollRev, savedRev' = savedRev,
    disk' = disk, keepUi, keepAgent,
  }
  // The server reads the file now.
  action pollServe = all {
    poll == "requested",
    poll' = "read", pollRev' = disk.rev, cacheRev' = cacheRev, savedRev' = savedRev,
    disk' = disk, keepUi, keepAgent,
  }
  // Its answer is shown when it arrives.
  action pollLand = all {
    poll == "read",
    poll' = "none", cacheRev' = pollRev, pollRev' = pollRev, savedRev' = savedRev,
    disk' = disk, keepUi, keepAgent,
  }

  action step = any { uiSend, uiServerRead, uiServerWrite, uiAnswer, agentStart, agentRead_, agentFinish, pollStart, pollServe, pollLand }
}

module fixed {
  import notes(LOCK = true, SEEN_CHECK = true, SETTLE_REFRESH = true, STAMP_SHOWN = true).*
}

module noLock {
  import notes(LOCK = false, SEEN_CHECK = true, SETTLE_REFRESH = true, STAMP_SHOWN = true).*
}

module noSeenCheck {
  import notes(LOCK = true, SEEN_CHECK = false, SETTLE_REFRESH = true, STAMP_SHOWN = true).*
}

module noRefresh {
  import notes(LOCK = true, SEEN_CHECK = true, SETTLE_REFRESH = false, STAMP_SHOWN = true).*
}

module stampNow {
  import notes(LOCK = true, SEEN_CHECK = true, SETTLE_REFRESH = true, STAMP_SHOWN = false).*
}
