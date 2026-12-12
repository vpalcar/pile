import { describe, expect, it } from "vitest";
import type { Inbox, InboxItem } from "../src/api";
import { bucketOf, chainsOf, countBuckets, entriesOf, walk } from "../src/components/inbox-variants/triage";

const item = (number: number, over: Partial<InboxItem> = {}): InboxItem =>
  ({ ref: { kind: "pr", number }, id: `pr-${number}`, title: `PR ${number}`, branch: `b${number}`, base: "main", author: null, state: "open", updatedAt: "", additions: 1, deletions: 1, reviewDecision: null, checks: null, stack: null, local: null, url: null, comments: 0, ...over }) as InboxItem;
const failing = { state: "failure", total: 2, passed: 1, failed: 1, pending: 0 } as InboxItem["checks"];
const passing = { state: "success", total: 2, passed: 2, failed: 0, pending: 0 } as InboxItem["checks"];

describe("bucketOf", () => {
  it("puts what's waiting for your review first, whatever its checks say", () => {
    expect(bucketOf(item(1, { checks: failing }), "needs_review")).toBe("review");
  });
  it("sorts your own PRs by who has the move", () => {
    expect(bucketOf(item(1, { checks: failing }), "mine")).toBe("fix");
    expect(bucketOf(item(1, { reviewDecision: "changes_requested" }), "mine")).toBe("fix");
    expect(bucketOf(item(1, { reviewDecision: "approved", checks: passing }), "mine")).toBe("ready");
    expect(bucketOf(item(1, { reviewDecision: "review_required" }), "mine")).toBe("waiting");
    expect(bucketOf(item(1, { reviewDecision: "approved", checks: { ...passing!, state: "pending" } }), "mine")).toBe("waiting");
  });
  it("keeps drafts and local branches apart", () => {
    expect(bucketOf(item(1, { state: "draft" }), "mine")).toBe("draft");
    expect(bucketOf(item(1, { state: "local" }), "local")).toBe("draft");
  });
});

describe("entriesOf", () => {
  const inbox = {
    groups: [
      { id: "needs_review", title: "", items: [item(1)] },
      { id: "mine", title: "", items: [item(1), item(2)] },
      { id: "others", title: "", searchOnly: true, items: [item(3)] },
    ],
  } as Inbox;
  it("lists each item once and leaves out search-only groups", () => {
    const entries = entriesOf(inbox);
    expect(entries.map((e) => e.item.id)).toEqual(["pr-1", "pr-2"]);
    expect(countBuckets(entries)).toMatchObject({ review: 1, waiting: 1 });
  });
});

describe("chainsOf", () => {
  it("hangs each PR off the one it's based on, siblings by number", () => {
    const entries = [item(3, { base: "b1" }), item(2, { base: "b1" }), item(1), item(4, { base: "b3" }), item(9)].map((i) => ({ item: i, group: "mine" as const, bucket: "waiting" as const }));
    const roots = chainsOf(entries);
    expect(roots.map((r) => r.entry.item.id)).toEqual(["pr-1", "pr-9"]);
    expect(walk(roots[0]).map((e) => e.item.id)).toEqual(["pr-1", "pr-2", "pr-3", "pr-4"]);
  });
});
