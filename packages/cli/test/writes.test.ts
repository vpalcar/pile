import { afterEach, describe, expect, it, vi } from "vitest";
import { Writes } from "../src/review/writes.js";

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

  it("leaves other PRs and reads without a time alone", () => {
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    const other = pr({ number: 2 });
    expect(w.apply(other)).toBe(other);
    const timeless = { number: 1, state: "open", draft: true };
    expect(w.apply(timeless)).toBe(timeless);
  });

  it("treats a merge as final and drops merged PRs from open lists", () => {
    const w = new Writes();
    w.merged(1);
    const later = pr({ updated_at: "2099-01-01T00:00:00Z", draft: false });
    expect(w.apply(later).merged_at).not.toBeNull();
    expect(w.open([later, pr({ number: 2 })]).map((p) => p.number)).toEqual([2]);
  });

  it("forgets changes after ten minutes", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T10:05:00Z") });
    const w = new Writes();
    w.draft(1, false, "2026-12-12T10:05:00Z");
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(w.apply(pr()).draft).toBe(true);
  });
});
