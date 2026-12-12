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

export class Writes {
  private known = new Map<number, Known>();

  /** A state GitHub reported at `updatedAt` (a mutation's answer, or any read). */
  draft(number: number, draft: boolean, updatedAt: string): void {
    this.learn(number, draft, Date.parse(updatedAt));
  }

  /** A confirmed merge. */
  merged(number: number): void {
    this.known.set(number, { merged: true, version: Date.now(), at: Date.now() });
  }

  private learn(number: number, draft: boolean, version: number): void {
    if (!Number.isFinite(version)) return;
    const known = this.known.get(number);
    if (known?.merged || (known && known.version >= version)) return;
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
    // A read without a time, or as new as what's known: GitHub's word.
    if (!Number.isFinite(version) || version >= known.version) return pr;
    return known.draft === undefined || pr.draft === known.draft ? pr : { ...pr, draft: known.draft };
  }

  /** Open PRs, as they are now: ones we merged drop out. */
  open<T extends PRStateFields>(prs: T[]): T[] {
    return prs.map((p) => this.apply(p)).filter((p) => p.state === "open" && !p.merged_at);
  }
}
