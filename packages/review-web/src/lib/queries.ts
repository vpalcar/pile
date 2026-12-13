import { QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Detail, InboxItem, ItemRef, Preferences } from "../api";
import { api, RequestError } from "./client";
import { keepKnownSignals } from "./inbox";
import { refKey, shareDetail as shareWith, stackPages } from "./share";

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

const fetchInbox = async (fresh: boolean) => keepKnownSignals(await api.inbox(fresh), queryClient.getQueryData(keys.inbox));

export const useInbox = () =>
  useQuery({
    queryKey: keys.inbox,
    queryFn: () => fetchInbox(invalidated(keys.inbox)),
    // The first answer may be the quick list; ask again until the full one is ready.
    // Each refresh costs GitHub requests (see the server's request budget): once a minute.
    // An answer from the server's cache while it reads a fresh one (`refreshing`): again shortly.
    refetchInterval: (query) => (query.state.data?.partial ? 1200 : query.state.data?.refreshing ? 2000 : 60_000),
  });

// -----------------------------------------------------------------------------
// PR and branch details

/** Checks running on the PR or anywhere in its stack. */
export const checksRunning = (detail: Detail | undefined) =>
  // (Only checks actually running: a required one that never reports, a renamed job
  // GitHub keeps "expected", would keep the page polling for good. The minute's poll
  // finds one that starts late.)
  !!detail && (detail.checks.some((c) => c.state === "pending" && !c.expected) || detail.stack.some((e) => e.checks?.state === "pending"));

/**
 * A PR or branch page. An invalidated one (after a change, or a manual refresh) asks
 * past the server's cache, and so does a prefetch of it: a neighbour warmed right after
 * a change must not bring back what the change replaced.
 */
export const fetchDetail = (ref: ItemRef) => {
  const key = keys.detail(ref);
  // While this page's own change is on its way, a poll keeps what's shown: the server's
  // answer would be from before the change. (Polling itself carries on.)
  // (Unless it was invalidated: then what GitHub has is wanted, after an error, say.)
  // The one re-read after the page opened goes past the server's cache (see useDetail);
  // held back by an edit, it waits for the next poll.
  const current = queryClient.getQueryData<Detail>(key);
  if (current && !invalidated(key) && queryClient.isMutating({ mutationKey: ["update", refKey(ref)] }) > 0) return Promise.resolve(current);
  const opened = openedPages.get(refKey(ref));
  const reread = !!opened && !opened.reread && Date.now() - opened.at >= 15_000;
  // While checks run, poll past the server's cache so progress shows up live.
  const answer = api.detail(ref, reread || invalidated(key) || checksRunning(current));
  // (Done once it has answered, or failed: a page that fails isn't asked every second.)
  if (reread) void answer.finally(() => (opened.reread = true)).catch(() => {});
  return answer;
};

/** When each page was opened, and whether its one re-read has gone (see useDetail). */
const openedPages = new Map<string, { at: number; reread: boolean }>();

export function useDetail(ref: ItemRef | null) {
  // When this page was opened: it's read once more 16s later (see below).
  const id = ref && refKey(ref);
  const openedAt = useMemo(() => {
    const at = Date.now();
    if (id) openedPages.set(id, { at, reread: false });
    return at;
  }, [id]);
  return useQuery({
    queryKey: ref ? keys.detail(ref) : ["detail", null],
    enabled: !!ref,
    queryFn: () => fetchDetail(ref!),
    // An answer from the server's cache while it reads a fresh one: again in a moment, so a
    // change made elsewhere (pile submit, github.com) shows in seconds, not at the next poll.
    // And once, 16s after the page is opened: GitHub's reads trail its writes by a second
    // or two, so a page opened right after a change can come back from before it; by then
    // the server's 15s cache has gone and it reads again. About one GraphQL point a page.
    refetchInterval: (query) => {
      if (query.state.data?.refreshing) return 2000;
      if (checksRunning(query.state.data)) return 15_000;
      // (Until the re-read has happened: a slow first load, or an edit, may have delayed it;
      // not past half a minute, nor for a page that's failing.)
      const opened = ref ? openedPages.get(refKey(ref)) : undefined;
      if (opened && !opened.reread && query.state.status !== "error" && Date.now() - opened.at < 30_000) return Math.max(1000, opened.at + 16_000 - Date.now());
      const sinceOpened = Date.now() - openedAt;
      return sinceOpened < 16_000 ? 16_000 - sinceOpened : 60_000;
    },
  });
}

/**
 * Warms a detail in the background (hover, neighbors), so opening it is instant. Past the
 * server's cache only when invalidated: a page you haven't opened needn't follow its checks.
 */
export const prefetchDetail = (ref: ItemRef) =>
  queryClient.prefetchQuery({ queryKey: keys.detail(ref), queryFn: () => api.detail(ref, invalidated(keys.detail(ref))), staleTime: 30_000 });

/** See share.ts: a PR's change shown on its stack's other pages. */
export const shareDetail = (detail: Detail) => shareWith(queryClient, detail);
/** Marks the other cached pages that list this PR to be re-read past the server's cache. */
export const invalidateStackPages = (ref: ItemRef) =>
  Promise.all(stackPages(queryClient, ref).map((queryKey) => queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" })));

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
      // A read still on its way (the page just opened) would land after this and undo it.
      void queryClient.cancelQueries({ queryKey: keys.preferences });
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
