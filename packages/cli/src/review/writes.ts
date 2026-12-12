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

interface Known {
  draft?: boolean;
  /** Merged by us: final, never undone. */
  merged?: boolean;
  /** GitHub's updatedAt for that state (ms). */
  version: number;
  /** When it was last learned (ms), to forget PRs no longer looked at. */
  at: number;
}

/** Forgotten after this long without a newer read: by then every read has caught up. */
const KEEP_MS = 10 * 60_000;
/**
 * Reads without a time (GitHub's stack listing) can't be ordered: they get the known
 * state only this soon after it was learned, the most GitHub's reads were seen to lag.
 */
const UNTIMED_MS = 20_000;

export class Writes {
  private known = new Map<number, Known>();

  /**
   * A draft/ready mutation's own answer. GitHub's times are to the second, so it also
   * replaces what's known at the same second: two quick toggles, the second one wins.
   */
  draft(number: number, draft: boolean, updatedAt: string): void {
    this.learn(number, draft, Date.parse(updatedAt), true);
  }

  /** A confirmed merge. */
  merged(number: number): void {
    this.known.set(number, { merged: true, version: Date.now(), at: Date.now() });
  }

  private learn(number: number, draft: boolean, version: number, ours = false): void {
    if (!Number.isFinite(version)) return;
    const known = this.known.get(number);
    if (known?.merged || (known && (ours ? known.version > version : known.version >= version))) return;
    this.known.set(number, { draft, version, at: Date.now() });
  }

  /** The PR as it is now, as far as this server knows; newer reads are learned from. */
  apply<T extends PRStateFields>(pr: T): T {
    const version = pr.updated_at ? Date.parse(pr.updated_at) : NaN;
    if (pr.draft !== undefined && pr.state === "open" && !pr.merged_at) this.learn(pr.number, pr.draft, version);
    const known = this.known.get(pr.number);
    if (!known) return pr;
    if (Date.now() - known.at > KEEP_MS) {
      this.known.delete(pr.number);
      return pr;
    }
    if (known.merged) return pr.merged_at ? pr : { ...pr, state: "closed", merged_at: new Date(known.version).toISOString() };
    // Newer than what's known: GitHub's word (learned above). The same second: what we
    // know, which may be our own change made within that second.
    if (Number.isFinite(version) ? version > known.version : Date.now() - known.at > UNTIMED_MS) return pr;
    return known.draft === undefined || pr.draft === known.draft ? pr : { ...pr, draft: known.draft };
  }

  /** Open PRs, as they are now: ones we merged drop out. */
  open<T extends PRStateFields>(prs: T[]): T[] {
    return prs.map((p) => this.apply(p)).filter((p) => p.state === "open" && !p.merged_at);
  }
}
