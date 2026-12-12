/**
 * The newest state this server has seen for each PR, laid over reads that are older.
 *
 * Reads of a PR disagree for a while after it changes: GitHub's search index (the inbox
 * query) trails by seconds, a read by number can trail by a second, and stack lookups
 * are kept for a minute. Every read carries GitHub's updatedAt, so they can be ordered:
 * whatever is seen with a newer updatedAt wins (a draft/ready mutation's own answer, a
 * PR page, an inbox row), and a read older than it is shown with the newer state.
 * Modelled in docs/models/write_overlay.qnt.
 */

/** The PR fields a newer read can correct (REST names, as every read is mapped to them). */
export interface PRStateFields {
  number: number;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  updated_at?: string;
}

type Known =
  /** Seen open, as a draft or not, at GitHub's updatedAt (ms); `ours` if from our own change. */
  | { draft: boolean; version: number; at: number; ours: boolean }
  /** Merged by us: final, never undone. */
  | { mergedAt: string; at: number };

/** Forgotten after this long without a newer read: by then every read has caught up. */
const KEEP_MS = 10 * 60_000;
/**
 * Reads without a time (GitHub's stack listing) can't be ordered: they get our own change
 * only this soon after it was made, the most GitHub's reads were seen to lag.
 */
const UNTIMED_MS = 20_000;

export class Writes {
  private known = new Map<number, Known>();

  /**
   * A draft/ready mutation's own answer. GitHub's times are to the second, so it also
   * replaces what's known from the same second: two quick toggles, the second one wins.
   */
  draft(number: number, draft: boolean, updatedAt: string): void {
    const version = Date.parse(updatedAt);
    const known = this.known.get(number);
    if (!Number.isFinite(version) || (known && ("mergedAt" in known || known.version > version))) return;
    this.known.set(number, { draft, version, at: Date.now(), ours: true });
  }

  /** A confirmed merge. */
  merged(number: number): void {
    this.known.set(number, { mergedAt: new Date().toISOString(), at: Date.now() });
  }

  /** The PR as it is now, as far as this server knows; newer reads are learned from. */
  apply<T extends PRStateFields>(pr: T): T {
    const version = pr.updated_at ? Date.parse(pr.updated_at) : NaN;
    let known = this.known.get(pr.number);
    if (known && Date.now() - known.at > KEEP_MS) {
      this.known.delete(pr.number);
      known = undefined;
    }
    if (known && "mergedAt" in known) return pr.merged_at ? pr : { ...pr, state: "closed", merged_at: known.mergedAt };
    // Newer than what's known: GitHub's word, and remembered. A read from the same second
    // keeps what's known (it may be our own change from that second).
    if (Number.isFinite(version) && pr.draft !== undefined && pr.state === "open" && !pr.merged_at && (!known || version > known.version)) {
      this.known.set(pr.number, { draft: pr.draft, version, at: Date.now(), ours: false });
      return pr;
    }
    // A read without a time (fresh, as far as anyone knows) gives way only to our own
    // change, and only just after it.
    if (!known || (!Number.isFinite(version) && (!known.ours || Date.now() - known.at > UNTIMED_MS)) || pr.draft === known.draft) return pr;
    return { ...pr, draft: known.draft };
  }

  /** Open PRs, as they are now: ones we merged drop out. Forgets what's gone quiet. */
  open<T extends PRStateFields>(prs: T[]): T[] {
    for (const [number, known] of this.known) if (Date.now() - known.at > KEEP_MS) this.known.delete(number);
    return prs.map((p) => this.apply(p)).filter((p) => p.state === "open" && !p.merged_at);
  }
}
