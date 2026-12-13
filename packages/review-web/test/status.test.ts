import { describe, expect, it } from "vitest";
import type { InboxItem, StackEntry } from "../src/api";
import { entryReadiness, readiness } from "../src/lib/status";

const entry = (over: Partial<StackEntry>): StackEntry => ({ ref: { kind: "pr", number: 2 }, title: "PR 2", branch: "b2", base: "main", state: "open", reviewDecision: null, isCurrent: false, ...over });
const item = (over: Partial<InboxItem>): InboxItem =>
  ({ ref: { kind: "pr", number: 2 }, id: "pr-2", title: "PR 2", branch: "b2", base: "main", author: null, state: "open", updatedAt: "", additions: null, deletions: null, reviewDecision: null, checks: null, stack: null, local: null, url: null, comments: 0, ...over }) as InboxItem;

describe("entryReadiness", () => {
  it("takes the state from the stack entry even when the inbox fills in checks", () => {
    // The inbox (polled separately) still has the PR as open; the page knows it's a draft now.
    const failing = { state: "failure", total: 6, failed: 2, pending: 0 } as InboxItem["checks"];
    expect(entryReadiness(entry({ state: "draft" }), [item({ state: "open", checks: failing })]).label).toBe("Draft");
    expect(entryReadiness(entry({ state: "open" }), [item({ state: "draft", checks: failing })]).label).toBe("Checks failing");
  });

  it("uses the inbox's checks and review for entries the page didn't enrich", () => {
    expect(entryReadiness(entry({}), [item({ reviewDecision: "approved", checks: { state: "success", total: 1, failed: 0, pending: 0 } as InboxItem["checks"] })]).label).toBe("Ready to merge");
  });

  it("prefers the entry's own checks when it has them", () => {
    expect(entryReadiness(entry({ checks: null, reviewDecision: "review_required" }), [item({ checks: { state: "failure", total: 1, failed: 1, pending: 0 } as InboxItem["checks"] })]).label).toBe("In review");
  });
});

describe("readiness with required checks", () => {
  const checks = (failed: number, required: { failing: string[]; waiting: string[] } | undefined) =>
    ({ state: failed ? "failure" : "success", total: 3, passed: 3 - failed, failed, pending: 0, required }) as InboxItem["checks"];

  it("isn't 'Checks failing' when only optional checks fail", () => {
    const r = readiness({ state: "open", decision: "approved", checks: checks(1, { failing: [], waiting: [] }) });
    expect(r.label).toBe("Ready to merge");
    expect(r.detail).toBe("Approved and required checks pass; 1 optional check failing.");
  });

  it("is 'Checks failing' when a required one fails, naming it", () => {
    const r = readiness({ state: "open", decision: "approved", checks: checks(1, { failing: ["test"], waiting: [] }) });
    expect([r.label, r.detail]).toEqual(["Checks failing", "Required check failing: test."]);
  });

  it("waits for required checks still running", () => {
    expect(readiness({ state: "open", decision: "approved", checks: checks(0, { failing: [], waiting: ["build"] }) }).label).toBe("Approved");
  });

  it("counts every check when the required ones aren't known", () => {
    expect(readiness({ state: "open", decision: "approved", checks: checks(1, undefined) }).label).toBe("Checks failing");
  });
});

describe("readiness with checks not all read", () => {
  it("never says ready when the required checks couldn't be judged", () => {
    const none = { state: "none", total: 0, passed: 0, failed: 0, pending: 0 } as InboxItem["checks"];
    expect(readiness({ state: "open", decision: "approved", checks: none }).label).toBe("Ready to merge");
    const unread = { ...none!, unread: true };
    const status = readiness({ state: "open", decision: "approved", checks: unread });
    expect(status.label).toBe("Approved");
    expect(status.detail).toMatch(/couldn't all be read/);
  });
});
