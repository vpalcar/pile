import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoMergeSeen, READ_LAG_MS, SEARCH_LAG_MS, Writes } from "../src/review/writes.js";

const pr = (over: Partial<{ number: number; state: string; draft: boolean; merged_at: string | null; updated_at: string }> = {}) => ({
  number: 1,
  state: "open",
  draft: true,
  merged_at: null,
  updated_at: "2026-12-12T10:00:00Z",
  ...over,
});

describe("Writes", () => {
  afterEach(() => vi.useRealTimers());

  it("corrects a read that predates our change", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    expect(w.apply(pr()).draft).toBe(false);
  });

  it("trusts a read as new as our change, or newer (a change made elsewhere)", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    expect(w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: false })).draft).toBe(false);
    expect(w.apply(pr({ updated_at: "2026-12-12T10:09:00Z", draft: true })).draft).toBe(true);
  });

  it("learns from a newer read and corrects older ones with it", () => {
    const w = new Writes();
    w.apply(pr({ updated_at: "2026-12-12T10:09:00Z", draft: false }));
    expect(w.apply(pr({ updated_at: "2026-12-12T10:00:00Z", draft: true })).draft).toBe(false);
    // An older read never replaces what's known.
    w.apply(pr({ updated_at: "2026-12-12T10:01:00Z", draft: true }));
    expect(w.apply(pr({ updated_at: "2026-12-12T10:00:00Z", draft: true })).draft).toBe(false);
  });

  it("leaves other PRs alone", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    const other = pr({ number: 2 });
    expect(w.apply(other)).toBe(other);
  });

  it("corrects reads without a time only shortly after learning", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T10:05:00Z") });
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    const timeless = { number: 1, state: "open", draft: true };
    expect(w.apply(timeless).draft).toBe(false);
    vi.advanceTimersByTime(20_001);
    expect(w.apply(timeless)).toBe(timeless);
  });

  it("lets a read without a time stand against what other reads said", () => {
    const w = new Writes();
    // Learned from a (lagging) read, not from our own change.
    w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: true }));
    const timeless = { number: 1, state: "open", draft: false };
    expect(w.apply(timeless)).toBe(timeless);
  });

  it("remembers a merge or close seen anywhere, dropping the PR from lagging open lists", () => {
    const w = new Writes();
    w.apply(pr({ state: "closed", merged_at: "2026-12-12T10:09:00Z", updated_at: "2026-12-12T10:09:00Z" }));
    const lagging = pr({ updated_at: "2026-12-12T10:00:00Z" });
    expect(w.apply(lagging).merged_at).not.toBeNull();
    expect(w.open([lagging])).toEqual([]);
  });

  it("dates a corrected read as the state it now shows", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    expect(w.apply(pr()).updated_at).toBe("2026-12-12T10:05:00Z");
  });

  it("keeps our own change ours when a newer read agrees with it", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    // A reviewer is auto-requested a second later: a newer read, same state.
    w.apply(pr({ updated_at: "2026-12-12T10:05:01Z", draft: false }));
    // GitHub's stack listing (no time) still lags: our change still corrects it.
    expect(w.apply({ number: 1, state: "open", draft: true }).draft).toBe(false);
  });

  it("keeps what's known against a same-second read saying otherwise (no flip-flopping)", () => {
    const w = new Writes();
    w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: true }));
    // Two reads of the same second disagree: every page shows the first, alike...
    for (let i = 0; i < 3; i++) {
      expect(w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: false })).draft).toBe(true);
      expect(w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: true })).draft).toBe(true);
    }
    // ...until GitHub's next change.
    expect(w.apply(pr({ updated_at: "2026-12-12T10:05:01Z", draft: false })).draft).toBe(false);
  });

  it("never lets our own draft change hide a merge seen elsewhere", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    // GitHub's stack listing (no time) says merged.
    const merged = { number: 1, state: "closed", draft: false, merged_at: "2026-12-12T10:05:10Z" };
    expect(w.apply(merged)).toBe(merged);
    expect(w.open([pr({ updated_at: "2026-12-12T10:00:00Z" })])).toEqual([]);
  });

  it("keeps merges, and our changes no newer read has agreed with, past ten minutes", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T10:05:00Z") });
    const w = new Writes();
    w.merged(1);
    w.draft(2, true, "2026-12-12T10:05:00Z");
    w.draft(3, true, "2026-12-12T10:05:00Z");
    w.apply(pr({ number: 3, updated_at: "2026-12-12T10:05:30Z", draft: true })); // agreed
    vi.advanceTimersByTime(11 * 60_000);
    // A cached snapshot from before them.
    expect(w.apply(pr({ number: 1, updated_at: "2026-12-12T10:00:00Z" })).merged_at).not.toBeNull();
    expect(w.apply(pr({ number: 2, updated_at: "2026-12-12T10:00:00Z", draft: false })).draft).toBe(true);
    expect(w.apply(pr({ number: 3, updated_at: "2026-12-12T10:00:00Z", draft: false })).draft).toBe(false);
    vi.useRealTimers();
  });

  it("keeps a merge final against any later read, timed or not", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T10:05:00Z") });
    const w = new Writes();
    w.merged(1);
    vi.advanceTimersByTime(25_000);
    expect(w.apply({ number: 1, state: "open", draft: false }).merged_at).not.toBeNull();
    expect(w.apply(pr({ updated_at: "2026-12-12T10:05:30Z", draft: false })).merged_at).not.toBeNull();
  });

  it("lets a reopen stand against a late read from before it (closed isn't final)", () => {
    const w = new Writes();
    w.apply(pr({ state: "open", draft: false, updated_at: "2026-12-12T10:05:00Z" })); // reopened
    const late = pr({ state: "closed", draft: false, updated_at: "2026-12-12T10:01:00Z" });
    expect(w.apply(late).state).toBe("open");
  });

  it("settles same-second changes for our own latest change", () => {
    const w = new Writes();
    // Ready, then straight back to draft, both answered at 10:05:00.
    w.draft(1, false, "2026-12-12T10:05:00Z");
    w.draft(1, true, "2026-12-12T10:05:00Z");
    expect(w.apply(pr({ updated_at: "2026-12-12T10:00:00Z", draft: false })).draft).toBe(true);
    // A read from that same second with the other state doesn't override it.
    expect(w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: false })).draft).toBe(true);
  });

  it("treats a merge as final and drops merged PRs from open lists", () => {
    const w = new Writes();
    w.merged(1);
    const later = pr({ updated_at: "2099-01-01T00:00:00Z", draft: false });
    expect(w.apply(later).merged_at).not.toBeNull();
    expect(w.open([later, pr({ number: 2 })]).map((p) => p.number)).toEqual([2]);
  });

  it("forgets what reads taught after ten minutes", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T10:05:00Z") });
    const w = new Writes();
    w.apply(pr({ updated_at: "2026-12-12T10:05:00Z", draft: false }));
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(w.apply(pr()).draft).toBe(true);
  });
});

describe("AutoMergeSeen", () => {
  /** A read asked for and answered at once. */
  const t = (ms: number) => ({ asked: ms, answered: ms });
  afterEach(() => vi.useRealTimers());
  const on = { method: "squash" };
  const at = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: ms });

  it("keeps our own change over reads made up to READ_LAG_MS after it, not later", () => {
    at(100_000);
    const seen = new AutoMergeSeen<typeof on>();
    seen.ours(1, on);
    expect(seen.apply(1, null, t(99_000))).toBe(on); // made before it
    expect(seen.apply(1, null, t(100_000 + READ_LAG_MS - 1))).toBe(on);
    expect(seen.apply(1, null, t(100_000 + READ_LAG_MS))).toBeNull(); // a change since
    // ...and that's what's known now: an earlier read that says on is older.
    expect(seen.apply(1, on, t(100_000))).toBeNull();
  });

  it("orders reads by when they were made: one that differs within READ_LAG_MS of a newer one is trailing it", () => {
    const seen = new AutoMergeSeen<typeof on>();
    expect(seen.apply(1, on, t(10_000))).toBe(on);
    expect(seen.apply(1, null, t(10_000 + READ_LAG_MS - 1))).toBe(on);
    expect(seen.apply(1, null, t(5_000))).toBe(on); // (an older read, from a cache)
    expect(seen.apply(1, null, t(10_000 + READ_LAG_MS))).toBeNull();
    // A read that agrees moves the window on.
    expect(seen.apply(1, null, t(30_000))).toBeNull();
    expect(seen.apply(1, on, t(30_000 + READ_LAG_MS - 1))).toBeNull();
  });

  it("allows a search read its longer lag: it neither replaces a newer state nor brings back an older one", () => {
    const seen = new AutoMergeSeen<typeof on>();
    seen.ours(1, null);
    const now = Date.now();
    expect(seen.apply(1, on, t(now + SEARCH_LAG_MS - 1), SEARCH_LAG_MS)).toBeNull(); // may be from before ours
    expect(seen.apply(1, on, t(now + SEARCH_LAG_MS), SEARCH_LAG_MS)).toBe(on); // can't be
    // A read of the PR made moments later that says off may only be trailing it.
    expect(seen.apply(1, null, t(now + SEARCH_LAG_MS + 1))).toBe(on);
  });

  it("keeps who turned it on and how over reads that only say it's on", () => {
    const seen = new AutoMergeSeen<typeof on>();
    seen.ours(1, on);
    expect(seen.apply(1, true, t(Date.now() + 1))).toBe(true);
    // (An older read that says it's off still gets the details.)
    expect(seen.apply(1, null, t(0))).toBe(on);
  });

  it("doesn't let a whole inbox of agreeing reads push out our own change", () => {
    const seen = new AutoMergeSeen<typeof on>();
    seen.ours(1, on);
    // Every row of a very big inbox, served again and again.
    for (let round = 0; round < 3; round++) for (let n = 2; n < 4500; n++) seen.apply(n, null, t(Date.now()));
    expect(seen.apply(1, null, t(Date.now()))).toBe(on);
  });

  it("shows the newest details known over an older read that agrees", () => {
    const seen = new AutoMergeSeen<{ method: string }>();
    const ours = { method: "squash" };
    seen.ours(1, ours);
    expect(seen.apply(1, { method: "merge" }, t(Date.now() - 30_000))).toBe(ours);
  });

  it("takes who turned it on and how from any read, when only an inbox's \"on\" was known", () => {
    const seen = new AutoMergeSeen<{ method: string }>();
    expect(seen.apply(1, true, t(10_000))).toBe(true);
    const page = { method: "rebase" };
    expect(seen.apply(1, page, t(9_000))).toBe(page);
    expect(seen.apply(1, true, t(11_000))).toBe(true);
    expect(seen.apply(1, null, t(8_000))).toBe(page);
  });

  it("counts a read as seen up to when it answered, not when it was asked", () => {
    const seen = new AutoMergeSeen<typeof on>();
    // Asked at 10s, answered at 14s: what it says may be from as late as 14s.
    expect(seen.apply(1, on, { asked: 10_000, answered: 14_000 })).toBe(on);
    // A read asked at 15s may trail to 10s: from before that, so it doesn't count.
    expect(seen.apply(1, null, t(15_000))).toBe(on);
    expect(seen.apply(1, null, t(19_000))).toBeNull();
  });

  it("leaves other PRs alone", () => {
    const seen = new AutoMergeSeen<typeof on>();
    seen.ours(1, on);
    expect(seen.apply(2, null, t(0))).toBeNull();
  });
});
