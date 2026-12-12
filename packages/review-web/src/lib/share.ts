import type { QueryClient } from "@tanstack/react-query";
import type { Detail, Inbox, ItemRef } from "../api";

export const refKey = (ref: ItemRef) => (ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`);

/** The server's merge rule for drafts (@pile/github merge-rules), dropped once a PR isn't one. */
export const DRAFT_BLOCKER = "PR is still a draft";

/**
 * A PR's new state, shown at once on every page whose stack lists it (and its inbox row);
 * each of those pages is re-read past the server's cache when next shown. Reads of those
 * pages already in flight are cancelled first: one that started before the change would
 * land after it and bring the old state back. An optimistic share (before GitHub has
 * answered) carries only the state and title: the PR's checks and blockers come with the
 * answer.
 */
export async function shareDetail(client: QueryClient, detail: Detail, { optimistic = false } = {}): Promise<void> {
  const self = refKey(detail.ref);
  const showing = client
    .getQueriesData<Detail>({ predicate: (q) => q.queryKey[0] === "detail" && q.queryKey[1] !== self })
    .filter(([, data]) => data?.stack.some((e) => refKey(e.ref) === self))
    .map(([key]) => key);
  await Promise.all(showing.map((queryKey) => client.cancelQueries({ queryKey, exact: true })));
  const own = optimistic ? undefined : detail.stack.find((e) => e.isCurrent);
  for (const queryKey of showing) {
    client.setQueryData<Detail>(queryKey, (data) =>
      data && {
        ...data,
        stack: data.stack.map((e) => {
          if (refKey(e.ref) !== self) return e;
          const blockers = own ? own.blockers : detail.state === "draft" ? e.blockers : e.blockers?.filter((b) => b !== DRAFT_BLOCKER);
          return { ...e, ...(own && { checks: own.checks, reviewDecision: own.reviewDecision }), blockers, state: detail.state, title: detail.title, isCurrent: false };
        }),
      },
    );
  }
  // The inbox row too: it's where you go next, and its own poll is a minute apart.
  client.setQueryData<Inbox>(["inbox"], (inbox) =>
    inbox && {
      ...inbox,
      groups: inbox.groups.map((g) => ({ ...g, items: g.items.map((i) => (refKey(i.ref) === self && detail.state !== "local" ? { ...i, state: detail.state, title: detail.title } : i)) })),
    },
  );
  await Promise.all(showing.map((queryKey) => client.invalidateQueries({ queryKey, exact: true, refetchType: "none" })));
}

/**
 * The server answers at once from a recent cache and refreshes it in the background.
 * An answer read from GitHub a while ago is asked for again shortly, so a change made
 * elsewhere (`pile submit`, github.com) shows within seconds instead of at the next
 * minute's poll. The refresh can take a few seconds, so the same old answer is asked
 * about again a few times, further apart, then left to the normal polling.
 *
 * `noteAnswer` runs once per answer (in the query function); `staleDelay` only reads,
 * as TanStack asks for the interval on every render and fetch.
 */
const RETRIES = [2_000, 4_000, 8_000];
const answers = new Map<string, { fetchedAt: string | undefined; repeats: number }>();

export function noteAnswer(key: string, fetchedAt: string | undefined): void {
  const last = answers.get(key);
  answers.set(key, { fetchedAt, repeats: last && last.fetchedAt === fetchedAt ? last.repeats + 1 : 0 });
}

export function staleDelay(key: string, fetchedAt: string | undefined, olderThanMs: number, now = Date.now()): number | null {
  if (!fetchedAt || now - Date.parse(fetchedAt) <= olderThanMs) return null;
  const last = answers.get(key);
  return RETRIES[last?.fetchedAt === fetchedAt ? last.repeats : 0] ?? null;
}
