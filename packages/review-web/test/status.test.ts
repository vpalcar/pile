import { describe, expect, it } from "vitest";
import type { InboxItem, StackEntry } from "../src/api";
import { entryReadiness } from "../src/lib/status";

const entry = (over: Partial<StackEntry>): StackEntry => ({ ref: { kind: "pr", number: 2 }, title: "PR 2", branch: "b2", base: "main", state: "open", reviewDecision: null, isCurrent: false, ...over });
const item = (over: Partial<InboxItem>): InboxItem =>
  ({ ref: { kind: "pr", number: 2 }, id: "pr-2", title: "PR 2", branch: "b2", base: "main", author: null, state: "open", updatedAt: "", additions: null, deletions: null, reviewDecision: null, checks: null, stack: null, local: null, url: null, comments: 0, ...over }) as InboxItem;

describe("entryReadiness", () => {
  it("takes the state from the stack entry when it's newer, even when the inbox fills in checks", () => {
    // The inbox (polled separately) still has the PR as open; the page knows it's a draft now.
    const failing = { state: "failure", total: 6, failed: 2, pending: 0 } as InboxItem["checks"];
    const later = { updatedAt: "2026-12-12T10:05:00Z" };
    expect(entryReadiness(entry({ state: "draft", ...later }), [item({ state: "open", checks: failing, updatedAt: "2026-12-12T10:00:00Z" })]).label).toBe("Draft");
    expect(entryReadiness(entry({ state: "open", ...later }), [item({ state: "draft", checks: failing, updatedAt: "2026-12-12T10:00:00Z" })]).label).toBe("Checks failing");
  });

  it("takes a newer inbox state even for an entry with its own checks (keeping those checks)", () => {
    const passing = { state: "success", total: 1, failed: 0, pending: 0 } as InboxItem["checks"];
    const e = entry({ state: "open", checks: passing, updatedAt: "2026-12-12T10:00:00Z" });
    expect(entryReadiness(e, [item({ state: "draft", updatedAt: "2026-12-12T10:05:00Z" })]).label).toBe("Draft");
  });

  it("takes the inbox row's word when the entry's time isn't known", () => {
    expect(entryReadiness(entry({ state: "open" }), [item({ state: "draft", updatedAt: "2026-12-12T10:00:00Z" })]).label).toBe("Draft");
  });

  it("takes the inbox row's word when it's newer than the page's", () => {
    const e = entry({ state: "draft", updatedAt: "2026-12-12T10:00:00Z" });
    expect(entryReadiness(e, [item({ state: "open", updatedAt: "2026-12-12T10:05:00Z" })]).label).toBe("Open");
    expect(entryReadiness(e, [item({ state: "open", updatedAt: "2026-12-12T09:55:00Z" })]).label).toBe("Draft");
  });

  it("uses the inbox's checks and review for entries the page didn't enrich", () => {
    expect(entryReadiness(entry({}), [item({ reviewDecision: "approved", checks: { state: "success", total: 1, failed: 0, pending: 0 } as InboxItem["checks"] })]).label).toBe("Ready to merge");
  });

  it("prefers the entry's own checks when it has them", () => {
    expect(entryReadiness(entry({ checks: null, reviewDecision: "review_required" }), [item({ checks: { state: "failure", total: 1, failed: 1, pending: 0 } as InboxItem["checks"] })]).label).toBe("In review");
  });
});
