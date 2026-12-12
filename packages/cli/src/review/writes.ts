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
 * GitHub had at some moment between t - lag and t: READ_LAG_MS for a read of the PR,
 * SEARCH_LAG_MS for the inbox's and search's (the search index is the read seen trailing
 * most; its fields were measured live keeping up, but which PRs it finds doesn't always).
 * A read that differs from what's known only replaces it when even its earliest moment is
 * after the latest moment what's known was seen (our own change: when GitHub answered
 * it); otherwise it may only be trailing, and what's known is shown. Pages never go back
 * to an older state; a change made elsewhere shows on its page once read READ_LAG_MS after
 * the latest read that said otherwise, and in the inbox SEARCH_LAG_MS after. Modelled in
 * docs/models/status_coherence.qnt.
 */
export const READ_LAG_MS = 5_000;
export const SEARCH_LAG_MS = 60_000;
/** PRs whose auto-merge is remembered (the least recently changed go first). */
const KNOWN_MAX = 5000;

/** When a read was asked for, and when it had answered (ms). */
export type ReadTime = { asked: number; answered: number };

export class AutoMergeSeen<A extends object> {
  /** Each PR's auto-merge (true: on, its details unknown), and the latest moment it was seen so. */
  private known = new Map<number, { autoMerge: A | true | null; seen: number }>();

  private remember(number: number, autoMerge: A | true | null, seen: number): void {
    this.known.delete(number); // (re-inserted: the least recently changed go first)
    this.known.set(number, { autoMerge, seen });
    if (this.known.size > KNOWN_MAX) this.known.delete(this.known.keys().next().value!);
  }

  /** Our own change, as GitHub answered it (null: off; true: on, how not known). */
  ours(number: number, autoMerge: A | true | null): void {
    // (Only "on", where on is known with its details: those stand.)
    const known = this.known.get(number);
    this.remember(number, autoMerge === true && known?.autoMerge ? known.autoMerge : autoMerge, Date.now());
  }

  /**
   * What a read says, as it is now: asked for at `at.asked` and answered by `at.answered`
   * (ms), so from some moment between `asked - lag` and `answered`. Only reads go in, never
   * what this returned: an answer read back would keep itself alive.
   */
  apply(number: number, read: A | true | null, at: ReadTime, lag = READ_LAG_MS): A | true | null {
    const known = this.known.get(number);
    // Agrees: seen so up to when it was made (updated in place: agreeing reads, a whole
    // inbox of them each time it's served, don't push out what changed). It keeps its own
    // details, who turned it on and how, unless it's from before what's known.
    if (known && !!known.autoMerge === !!read) {
      // (Details where only "on" was known are new, however old the read.)
      const newer = at.asked >= known.seen || known.autoMerge === true;
      if (read !== true && newer) known.autoMerge = read;
      known.seen = Math.max(known.seen, at.answered);
      return newer || read === true ? read : known.autoMerge;
    }
    // From after what's known, even if it trails as far as it may: a change since.
    if (!known || at.asked - lag >= known.seen) {
      this.remember(number, read, at.answered);
      return read;
    }
    return known.autoMerge;
  }
}
