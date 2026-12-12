import type { QueryClient } from "@tanstack/react-query";
import type { Detail, Inbox, ItemRef } from "../api";

export const refKey = (ref: ItemRef) => (ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`);

/**
 * A PR's new state, shown at once on every page whose stack lists it; each of those is
 * re-read past the server's cache when next shown. Reads of those pages already in
 * flight are cancelled first: one that started before the change would land after it
 * and bring the old state back.
 */
export async function shareDetail(client: QueryClient, detail: Detail): Promise<void> {
  const self = refKey(detail.ref);
  const others = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] === "detail" && query.queryKey[1] !== self;
  await client.cancelQueries({ predicate: others });
  const own = detail.stack.find((e) => e.isCurrent);
  for (const [key, data] of client.getQueriesData<Detail>({ predicate: others })) {
    if (!data?.stack.some((e) => refKey(e.ref) === self)) continue;
    client.setQueryData<Detail>(key, {
      ...data,
      stack: data.stack.map((e) =>
        refKey(e.ref) === self
          ? { ...e, ...(own && { checks: own.checks, reviewDecision: own.reviewDecision, blockers: own.blockers }), state: detail.state, title: detail.title, isCurrent: false }
          : e,
      ),
    });
  }
  // The inbox row too: it's where you go next, and its own poll is a minute apart.
  client.setQueryData<Inbox>(["inbox"], (inbox) =>
    inbox && {
      ...inbox,
      groups: inbox.groups.map((g) => ({ ...g, items: g.items.map((i) => (refKey(i.ref) === self && detail.state !== "local" ? { ...i, state: detail.state, title: detail.title } : i)) })),
    },
  );
  await client.invalidateQueries({ predicate: others, refetchType: "none" });
}

/**
 * The server answers at once from a recent cache and refreshes it in the background.
 * An answer read from GitHub a while ago is asked for again shortly, so a change made
 * elsewhere (`pile submit`, github.com) shows within seconds instead of at the next
 * minute's poll. The refresh can take a few seconds, so the same old answer is asked
 * about again a few times, further apart, then left to the normal polling.
 */
const RETRIES = [2_000, 4_000, 8_000];
const asked = new Map<string, number>();
export function soonIfStale(fetchedAt: string | undefined, olderThanMs: number, now = Date.now()): number | null {
  if (!fetchedAt || now - Date.parse(fetchedAt) <= olderThanMs) return null;
  const tries = asked.get(fetchedAt) ?? 0;
  if (tries >= RETRIES.length) return null;
  if (asked.size > 500) asked.clear();
  asked.set(fetchedAt, tries + 1);
  return RETRIES[tries];
}
