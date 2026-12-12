import type { Inbox, InboxGroup, InboxItem } from "../../api";
import { itemReadiness } from "../../lib/status";

/**
 * Who the ball is with, for the variants that sort by it. The default inbox groups by
 * where a PR came from; this groups by what you should do about it.
 */
export type Bucket = "fix" | "review" | "ready" | "waiting" | "draft";

export interface Entry {
  item: InboxItem;
  /** The inbox group the item came from. */
  group: InboxGroup["id"];
  bucket: Bucket;
}

/** Most pressing first. */
export const BUCKET_ORDER: Bucket[] = ["fix", "review", "ready", "waiting", "draft"];

export const BUCKET_TITLES: Record<Bucket, string> = {
  fix: "Needs your changes",
  review: "Needs your review",
  ready: "Ready to merge",
  waiting: "Waiting on others",
  draft: "Drafts and local",
};

/** Buckets where the next move is yours, and not just waiting. */
export const NEEDS_ME: Bucket[] = ["fix", "review", "ready"];

export function bucketOf(item: InboxItem, group: InboxGroup["id"]): Bucket {
  if (item.state === "draft" || item.state === "local") return "draft";
  if (group === "needs_review") return "review";
  const status = itemReadiness(item);
  if (status.tone === "red") return "fix";
  if (status.label === "Ready to merge") return "ready";
  return "waiting";
}

/** The inbox's own PRs and branches (never search-only ones), once each. */
export function entriesOf(inbox: Inbox | undefined): Entry[] {
  const seen = new Set<string>();
  const result: Entry[] = [];
  for (const group of inbox?.groups ?? []) {
    if (group.searchOnly || group.id === "others") continue;
    for (const item of group.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      result.push({ item, group: group.id, bucket: bucketOf(item, group.id) });
    }
  }
  return result;
}

/** Sorts by bucket, then most recently updated. */
export function byUrgency(a: Entry, b: Entry): number {
  return BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket) || (b.item.updatedAt ?? "").localeCompare(a.item.updatedAt ?? "");
}

/** One sentence on why it's in its bucket. */
export function reasonFor(entry: Entry): string {
  const status = itemReadiness(entry.item);
  if (entry.bucket === "review") return entry.item.author ? `${entry.item.author.login} asked for your review.` : "Waiting for your review.";
  return status.detail.replace(/`/g, "");
}

/** The label on the one thing to do next. */
export const ACTION: Record<Bucket, string> = {
  fix: "Open and fix",
  review: "Start review",
  ready: "Open to merge",
  waiting: "Open",
  draft: "Open",
};

/** How many entries are in each bucket. */
export function countBuckets(entries: Entry[]): Record<Bucket, number> {
  const counts: Record<Bucket, number> = { fix: 0, review: 0, ready: 0, waiting: 0, draft: 0 };
  for (const e of entries) counts[e.bucket]++;
  return counts;
}

/**
 * A stack as a tree: items whose base is another item's branch hang off it, in the
 * order they're given. Roots sit on something that isn't listed (the trunk).
 */
export interface ChainNode {
  entry: Entry;
  children: ChainNode[];
}

export function chainsOf(entries: Entry[]): ChainNode[] {
  const nodes = new Map(entries.map((e) => [e.item.branch, { entry: e, children: [] as ChainNode[] }]));
  const roots: ChainNode[] = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(node.entry.item.base);
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const number = (n: ChainNode) => (n.entry.item.ref.kind === "pr" ? n.entry.item.ref.number : Infinity);
  for (const node of nodes.values()) node.children.sort((a, b) => number(a) - number(b));
  return roots.sort((a, b) => number(a) - number(b));
}

/** Every node of a chain, parents before children. */
export function walk(node: ChainNode): Entry[] {
  return [node.entry, ...node.children.flatMap(walk)];
}
