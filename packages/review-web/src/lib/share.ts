import type { QueryClient } from "@tanstack/react-query";
import type { Detail, Inbox, ItemRef } from "../api";
import { withItemState } from "./inbox";

export const refKey = (ref: ItemRef) => (ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`);

/** The cached pages (other than its own) whose stack lists this PR. */
export function stackPages(client: QueryClient, ref: ItemRef): Array<readonly unknown[]> {
  const self = refKey(ref);
  return client
    .getQueriesData<Detail>({ predicate: (q) => q.queryKey[0] === "detail" && q.queryKey[1] !== self })
    .filter(([, data]) => data?.stack.some((e) => refKey(e.ref) === self))
    .map(([key]) => key);
}

/**
 * A PR's new state, as GitHub answered a change made in the app, shown at once on every
 * page whose stack lists it and on its inbox row; each of those pages is re-read past the
 * server's cache when next shown. Reads of those pages already in flight are cancelled
 * first: one that started before the change would land after it and bring the old
 * state back.
 */
export async function shareDetail(client: QueryClient, detail: Detail): Promise<void> {
  const self = refKey(detail.ref);
  const showing = stackPages(client, detail.ref);
  await Promise.all(showing.map((queryKey) => client.cancelQueries({ queryKey, exact: true })));
  const own = detail.stack.find((e) => e.isCurrent);
  for (const queryKey of showing) {
    client.setQueryData<Detail>(queryKey, (data) =>
      data && {
        ...data,
        stack: data.stack.map((e) =>
          refKey(e.ref) === self
            ? {
                ...e,
                // Only what the answer knows: an entry still waiting for its checks keeps the old ones.
                ...(own?.checks !== undefined && { checks: own.checks }),
                ...(own?.reviewDecision != null && { reviewDecision: own.reviewDecision }),
                ...(own?.blockers !== undefined && { blockers: own.blockers }),
                ...(own?.warnings !== undefined && { warnings: own.warnings }),
                state: detail.state,
                title: detail.title,
                isCurrent: false,
              }
            : e,
        ),
      },
    );
  }
  if (detail.state !== "local") client.setQueryData<Inbox>(["inbox"], (inbox) => inbox && withItemState(inbox, (ref) => refKey(ref) === self, detail.state as Exclude<Detail["state"], "local">, detail.title));
  await Promise.all(showing.map((queryKey) => client.invalidateQueries({ queryKey, exact: true, refetchType: "none" })));
}
