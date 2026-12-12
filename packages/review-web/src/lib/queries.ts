import { QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { Detail, InboxItem, ItemRef, Preferences } from "../api";
import { api, RequestError } from "./client";
import { keepKnownSignals } from "./inbox";
import { noteAnswer, refKey, shareDetail as shareWith, staleDelay } from "./share";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      gcTime: 10 * 60_000,
      // A 4xx won't change by asking again; a hiccup might.
      retry: (count, error) => count < 1 && !(error instanceof RequestError && error.status < 500),
      retryDelay: 400,
    },
  },
});

export { refKey };

export const keys = {
  session: ["session"] as const,
  inbox: ["inbox"] as const,
  detail: (ref: ItemRef) => ["detail", refKey(ref)] as const,
  options: ["options"] as const,
  preferences: ["preferences"] as const,
  notes: (branch: string) => ["notes", branch] as const,
};

/**
 * The server answers from a short-lived cache. A query that was explicitly
 * invalidated (after a change, or a manual refresh) asks past it, so
 * `invalidateQueries` always means "show me what GitHub has now".
 */
const invalidated = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated ?? false;

// -----------------------------------------------------------------------------
// Session

export const useSession = () => useQuery({ queryKey: keys.session, queryFn: api.session, staleTime: Infinity });

// -----------------------------------------------------------------------------
// Inbox

const fetchInbox = async (fresh: boolean) => {
  const inbox = await api.inbox(fresh);
  noteAnswer("inbox", inbox.fetchedAt);
  return keepKnownSignals(inbox, queryClient.getQueryData(keys.inbox));
};

export const useInbox = () =>
  useQuery({
    queryKey: keys.inbox,
    queryFn: () => fetchInbox(invalidated(keys.inbox)),
    // The first answer may be the quick list; ask again until the full one is ready.
    // Each refresh costs GitHub requests (see the server's request budget): once a minute.
    refetchInterval: (query) => (query.state.data?.partial ? 1200 : (staleDelay("inbox", query.state.data?.fetchedAt, 20_000) ?? 60_000)),
  });

// -----------------------------------------------------------------------------
// PR and branch details

/** Checks running on the PR or anywhere in its stack. */
export const checksRunning = (detail: Detail | undefined) =>
  !!detail && (detail.checks.some((c) => c.state === "pending") || detail.stack.some((e) => e.checks?.state === "pending"));

/**
 * A PR or branch page. An invalidated one (after a change, or a manual refresh) asks
 * past the server's cache, and so does a prefetch of it: a neighbour warmed right after
 * a change must not bring back what the change replaced.
 */
const fetchDetail = async (ref: ItemRef) => {
  const key = keys.detail(ref);
  // While checks run, poll past the server's cache so progress shows up live.
  const detail = await api.detail(ref, invalidated(key) || checksRunning(queryClient.getQueryData(key)));
  noteAnswer(refKey(ref), detail.fetchedAt);
  return detail;
};

export const useDetail = (ref: ItemRef | null) =>
  useQuery({
    queryKey: ref ? keys.detail(ref) : ["detail", null],
    enabled: !!ref,
    queryFn: () => fetchDetail(ref!),
    // A page's first read can predate a change made a moment before (GitHub's reads trail
    // writes by a second): look once more after the server's 15s cache, then every minute.
    refetchInterval: (query) =>
      (ref && staleDelay(refKey(ref), query.state.data?.fetchedAt, 15_000)) ?? (checksRunning(query.state.data) || query.state.dataUpdateCount === 1 ? 16_000 : 60_000),
  });

/** Warms a detail in the background (hover, neighbors), so opening it is instant. */
export const prefetchDetail = (ref: ItemRef) => queryClient.prefetchQuery({ queryKey: keys.detail(ref), queryFn: () => fetchDetail(ref), staleTime: 30_000 });

/** See share.ts: a PR's change shown on its stack's other pages. */
export const shareDetail = (detail: Detail, options?: { optimistic?: boolean }) => shareWith(queryClient, detail, options);

// -----------------------------------------------------------------------------
// Repository options (reviewers, assignees, labels)

export const useOptions = (enabled: boolean) => useQuery({ queryKey: keys.options, queryFn: api.options, enabled, staleTime: 5 * 60_000 });

// -----------------------------------------------------------------------------
// Preferences (theme, diff layout): saved by the server in ~/.config/pile/review.json

type Pref<K extends keyof Preferences> = NonNullable<Preferences[K]>;

/** One preference, its setter applying at once and saving in the background. */
export function usePreference<K extends keyof Preferences>(key: K, fallback: Pref<K>): [Pref<K>, (next: Pref<K> | ((current: Pref<K>) => Pref<K>)) => void] {
  const { data } = useQuery({ queryKey: keys.preferences, queryFn: api.preferences, staleTime: Infinity });
  const value = (data?.[key] ?? fallback) as Pref<K>;
  const set = useCallback(
    (next: Pref<K> | ((current: Pref<K>) => Pref<K>)) => {
      const current = (queryClient.getQueryData<Preferences>(keys.preferences)?.[key] ?? fallback) as Pref<K>;
      const resolved = typeof next === "function" ? (next as (c: Pref<K>) => Pref<K>)(current) : next;
      queryClient.setQueryData<Preferences>(keys.preferences, (p) => ({ ...p, [key]: resolved }));
      api.setPreferences({ [key]: resolved } as Preferences).catch(() => {});
    },
    [key, fallback],
  );
  return [value, set];
}

// -----------------------------------------------------------------------------
// Search across every open PR in the repo (everyone else's aren't in the inbox)

/**
 * Asks GitHub once typing pauses; results are kept a minute per query. `searching`
 * covers both the pause and the request, so a "no results" never shows too early.
 */
export function useRepoSearch(text: string): { items: InboxItem[]; searching: boolean } {
  const [q, setQ] = useState("");
  const wanted = text.trim();
  useEffect(() => {
    const timer = setTimeout(() => setQ(wanted), 250);
    return () => clearTimeout(timer);
  }, [wanted]);
  const { data, isFetching } = useQuery({ queryKey: ["search", q], queryFn: () => api.search(q), enabled: q.length >= 2, staleTime: 60_000 });
  if (wanted.length < 2) return { items: [], searching: false };
  return { items: q === wanted ? (data ?? []) : [], searching: q !== wanted || isFetching };
}
