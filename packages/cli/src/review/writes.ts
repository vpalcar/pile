/**
 * The newest state this server has seen for each PR, laid over reads that are older.
 *
 * Reads of a PR disagree for a while after it changes: GitHub's search index (the inbox
 * query) trails by seconds, a read by number can trail by a second, and stack lookups
 * are kept for a minute. Every read carries GitHub's updatedAt, so they can be ordered:
 * whatever is seen with a newer updatedAt wins (a draft/ready mutation's own answer, a
 * PR page, an inbox row), and a read older than it is shown with the newer state:
 * open or draft, closed, or merged. Modelled in docs/models/write_overlay.qnt.
 */

/** The PR fields a newer read can correct (REST names, as every read is mapped to them). */
export interface PRStateFields {
  number: number;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  updated_at?: string;
}

interface Known {
  state: string;
  draft: boolean;
  mergedAt: string | null;
  /** GitHub's updatedAt for that state (ms); Infinity for a merge (final). */
  version: number;
  /** The same, as GitHub wrote it (reads compared by string keep matching). */
  updatedAt: string | undefined;
  /** When this state was first seen (ms): it's forgotten ten minutes later. */
  at: number;
  /**
   * Our own change, at GitHub's time for it: reads without a time give way to it for a
   * moment, and a different read from that same second does too (ties go to ours).
   */
  ours: { version: number } | null;
  /** A read newer than our change has agreed with it: every read path can now say it. */
  confirmed?: boolean;
}

/**
 * What's known about a PR is forgotten this long after it was first seen: by then every
 * read has caught up. Merges, and our own changes no newer read has agreed with, are kept
 * longer: a cached snapshot from before them may still be served (after rebuilds failed
 * for want of quota, say, which comes back within the hour).
 */
const KEEP_MS = 10 * 60_000;
const KEEP_LONG_MS = 60 * 60_000;
const expired = (known: Known) => Date.now() - known.at > (known.mergedAt || (known.ours && !known.confirmed) ? KEEP_LONG_MS : KEEP_MS);
/**
 * Reads without a time (GitHub's stack listing) can't be ordered: they get our own change
 * only this soon after it was made, the most GitHub's reads were seen to lag.
 */
const UNTIMED_MS = 20_000;

type State = Pick<Known, "state" | "draft" | "mergedAt">;
const sameState = (a: State, b: State) => a.state === b.state && a.draft === b.draft && !!a.mergedAt === !!b.mergedAt;

export class Writes {
  private known = new Map<number, Known>();

  /**
   * A draft/ready mutation's own answer. GitHub's times are to the second, so it also
   * replaces what's known from the same second (mutations of one PR run in order, so
   * the last answer is the last change).
   */
  draft(number: number, draft: boolean, updatedAt: string): void {
    const version = Date.parse(updatedAt);
    const known = this.known.get(number);
    if (!Number.isFinite(version) || (known && known.version > version)) return;
    this.known.set(number, { state: "open", draft, mergedAt: null, version, updatedAt, at: Date.now(), ours: { version } });
  }

  /** A merge we made: final. */
  merged(number: number): void {
    this.known.set(number, { state: "closed", draft: false, mergedAt: new Date().toISOString(), version: Infinity, updatedAt: undefined, at: Date.now(), ours: { version: Infinity } });
  }

  /** The PR as it is now, as far as this server knows; newer reads are learned from. */
  apply<T extends PRStateFields>(pr: T): T {
    const version = pr.updated_at ? Date.parse(pr.updated_at) : NaN;
    let known = this.known.get(pr.number);
    if (known && expired(known)) {
      this.known.delete(pr.number);
      known = undefined;
    }
    const read: State = { state: pr.state, draft: !!pr.draft, mergedAt: pr.merged_at ?? null };
    // Newer than what's known: GitHub's word, and remembered. One that agrees keeps
    // what's known about it (our own change, and since when).
    if (Number.isFinite(version) && (!known || version > known.version)) {
      this.known.set(pr.number, known && sameState(known, read) ? { ...known, version, updatedAt: pr.updated_at, confirmed: true } : { ...read, version, updatedAt: pr.updated_at, at: Date.now(), ours: null });
      return pr;
    }
    // (Agreeing reads teach nothing: they may be this overlay's own output, read again.)
    if (!known || sameState(known, read)) return pr;
    // A merge is final: no read, untimed, same-second or late, brings the PR back.
    if (known.mergedAt) return { ...pr, state: known.state, draft: known.draft, merged_at: known.mergedAt, updated_at: known.updatedAt ?? pr.updated_at };
    // A read that shows it merged, whatever its time, is taken and remembered: a merge is
    // final. (Closed and open are ordered by time like any state: a PR can be reopened.)
    if (read.mergedAt && !known.mergedAt) {
      this.known.set(pr.number, { ...read, version: Infinity, updatedAt: pr.updated_at, at: Date.now(), ours: null });
      return pr;
    }
    // A read from the same second as what's known, saying something else: there's no
    // telling which came last, so what's known stands (ours, or the first seen), and every
    // page shows the same until GitHub's next change. (As modelled: only newer reads teach.
    // So a change elsewhere in the very second of ours shows once anything else changes
    // the PR, or the hour is up: rare enough to accept for pages that never flip-flop.)
    // A read without a time (fresh, as far as anyone knows) gives way only to our own
    // change, and only just after it.
    if (!Number.isFinite(version) && (!known.ours || Date.now() - known.at > UNTIMED_MS)) return pr;
    // (Dated as what it is: the newer state, so whoever compares times picks it.)
    const updated_at = Number.isFinite(known.version) ? (known.updatedAt ?? new Date(known.version).toISOString()) : pr.updated_at;
    return { ...pr, state: known.state, draft: known.draft, merged_at: known.mergedAt, updated_at };
  }

  /** Open PRs, as they are now: merged and closed ones drop out. Forgets what's gone quiet. */
  open<T extends PRStateFields>(prs: T[]): T[] {
    for (const [number, known] of this.known) if (expired(known)) this.known.delete(number);
    return prs.map((p) => this.apply(p)).filter((p) => p.state === "open" && !p.merged_at);
  }
}

/**
 * Auto-merge as it is now, over reads that lag. GitHub doesn't move a PR's updatedAt when
 * auto-merge is turned on or off, so reads of it can't be ordered by GitHub's time as
 * states are above: they're ordered by when they were made. A read made at t says what
 * GitHub had at some moment between t - READ_LAG_MS and t (the inbox's search too: its
 * fields were seen changing in the same 150ms as a read of the PR, tmp/live/stat2). So a
 * read that differs from what's known only replaces it when even its earliest moment is
 * after the latest moment what's known was seen (our own change: when GitHub answered
 * it); otherwise it may only be trailing, and what's known is shown. Pages never go back
 * to an older state, and a change made elsewhere shows once a read made READ_LAG_MS after
 * it, and after what was last seen, says so. Modelled in docs/models/status_coherence.qnt.
 */
export const READ_LAG_MS = 5_000;
/**
 * Our own change also stands this long over the inbox's and search's reads: the search
 * index is the one read this codebase has seen trail writes (which PRs it finds), so
 * after our own change it's given more room than measured for these fields.
 */
export const OURS_OVER_SEARCH_MS = 60_000;
/** PRs whose auto-merge is remembered (the least recently changed go first). */
const KNOWN_MAX = 5000;

export class AutoMergeSeen<A extends object> {
  /** Each PR's auto-merge (true: on, its details unknown), and the latest moment it was seen so. */
  private known = new Map<number, { autoMerge: A | true | null; seen: number; oursUntil?: number }>();

  private remember(number: number, autoMerge: A | true | null, seen: number, oursUntil?: number): void {
    this.known.delete(number); // (re-inserted: the least recently changed go first)
    this.known.set(number, { autoMerge, seen, oursUntil });
    if (this.known.size > KNOWN_MAX) this.known.delete(this.known.keys().next().value!);
  }

  /** Our own change, as GitHub answered it (null: off; true: on, how not known). */
  ours(number: number, autoMerge: A | true | null): void {
    this.remember(number, autoMerge, Date.now(), Date.now() + OURS_OVER_SEARCH_MS);
  }

  /**
   * What a read made at `readAt` (when it was asked: ms) says, as it is now. Only reads go
   * in, never what this returned: an answer read back would keep itself alive.
   */
  apply(number: number, read: A | true | null, readAt: number, search = false): A | true | null {
    const known = this.known.get(number);
    // Agrees: seen so up to when it was made (updated in place: agreeing reads, a whole
    // inbox of them each time it's served, don't push out what changed). It keeps its own
    // details, who turned it on and how, or the ones known.
    if (known && !!known.autoMerge === !!read) {
      // (Details from a read made before what's known, our own change say, are older.)
      if (read !== true && readAt >= known.seen) known.autoMerge = read;
      known.seen = Math.max(known.seen, readAt);
      return read;
    }
    // From after what's known, even if it trails as far as it may: a change since.
    if (!known || (readAt - READ_LAG_MS >= known.seen && !(search && known.oursUntil !== undefined && readAt < known.oursUntil))) {
      this.remember(number, read, readAt);
      return read;
    }
    return known.autoMerge;
  }
}
