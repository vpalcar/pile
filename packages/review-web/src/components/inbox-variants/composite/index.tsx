// The composite: a "next up" strip for the one thing to do first (focus), buckets you
// can filter by (board), stacks shown as a row of status pips (stacks), and the
// selected PR's details beside the list (split).
import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import type { InboxItem } from "../../../api";
import { itemReadiness } from "../../../lib/status";
import { navigate } from "../../../lib/util";
import { Avatar, buttonClass, ChecksDot, cx, Kbd } from "../../ui";
import { PreviewPanel } from "../Preview";
import { agoOf, commentsOf, ItemLink, labelOf, Loading, Nothing, TONE_BG, useEntries, useListNav, type VariantProps } from "../shared";
import { ACTION, BUCKET_ORDER, BUCKET_TITLES, byUrgency, chainsOf, countBuckets, reasonFor, walk, type Bucket } from "../triage";

const DOT: Record<Bucket, string> = { fix: "bg-bad", review: "bg-accent", ready: "bg-ok", waiting: "bg-fg-4", draft: "bg-fg-4" };

export default function CompositePage({ inbox, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const [only, setOnly] = useState<Bucket | null>(null);
  const counts = countBuckets(entries);
  const sorted = useMemo(() => [...entries].sort(byUrgency), [entries]);
  const list = only ? sorted.filter((e) => e.bucket === only) : sorted;
  const nav = useListNav(list.map((e) => e.item));
  const next = sorted.find((e) => e.bucket === "fix" || e.bucket === "review" || e.bucket === "ready");

  // Each PR's stack, bottom first, for its row of pips.
  const stackOf = useMemo(() => {
    const map = new Map<string, InboxItem[]>();
    for (const root of chainsOf(entries)) {
      const members = walk(root).map((e) => e.item);
      if (members.length > 1) members.forEach((m) => map.set(m.id, members));
    }
    return map;
  }, [entries]);

  return (
    <div data-page="inbox" data-variant="composite" data-partial={inbox?.partial ? "" : undefined} className="flex h-[calc(100vh-var(--topbar-h))] min-h-[460px] flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-6 py-3">
        {next ? (
          <ItemLink item={next.item} data-row={undefined} data-next className="flex min-w-0 flex-1 items-center gap-3 text-fg">
            <span className="shrink-0 text-xs font-medium text-fg-3">Next up</span>
            <i className={cx("size-2 shrink-0 rounded-full", DOT[next.bucket])} />
            <span className="truncate text-sm font-semibold tracking-[-0.01em]">{next.item.title}</span>
            <span className="hidden shrink-0 truncate text-[12.5px] text-fg-3 min-[1200px]:inline">{reasonFor(next)}</span>
            <span className={cx(buttonClass({ variant: next.bucket === "ready" ? "success" : "primary" }), "ml-auto")}>
              {ACTION[next.bucket]} <ArrowRight size={13} />
            </span>
          </ItemLink>
        ) : (
          <span className="flex-1 text-sm text-fg-2">{loading && !inbox ? "Loading pull requests…" : "Nothing needs you right now."}</span>
        )}
        <div className="flex items-center gap-1" role="group" aria-label="Filter by who has the move">
          {BUCKET_ORDER.map((b) => (
            <button
              key={b}
              aria-pressed={only === b}
              onClick={() => setOnly(only === b ? null : b)}
              data-tip={BUCKET_TITLES[b]}
              className={cx("inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs tabular", only === b ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2", counts[b] === 0 && "opacity-40")}
            >
              <i className={cx("size-2 rounded-full", DOT[b])} />
              {counts[b]}
            </button>
          ))}
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        <nav className="w-[440px] shrink-0 overflow-y-auto border-r border-line pb-6" aria-label="Pull requests">
          {loading && !inbox ? (
            <div className="p-4">
              <Loading />
            </div>
          ) : list.length === 0 ? (
            <div className="p-4">
              <Nothing onSearch={onSearch} />
            </div>
          ) : (
            list.map(({ item, bucket }, i) => {
              const active = nav.current?.id === item.id;
              const stack = stackOf.get(item.id);
              return (
                <div key={item.id}>
                  {(i === 0 || list[i - 1].bucket !== bucket) && (
                    <h2 className="sticky top-0 z-10 flex h-8 items-center gap-2 border-b border-line bg-bg px-4 text-xs font-semibold text-fg-2" data-section={bucket}>
                      {BUCKET_TITLES[bucket]}
                      <span className="font-normal text-fg-3 tabular">{counts[bucket]}</span>
                    </h2>
                  )}
                  <ItemLink
                    item={item}
                    onPick={nav.select}
                    onDoubleClick={() => navigate(item.ref)}
                    className={cx("block border-b border-line px-4 py-2.5 text-fg", active ? "bg-accent-soft shadow-[inset_2px_0_0_var(--accent)]" : "hover:bg-hover")}
                  >
                    <span className="flex items-center gap-2">
                      <span className="shrink-0 text-xs text-fg-3 tabular">{labelOf(item)}</span>
                      <span className="truncate text-[13px] font-medium">{item.title}</span>
                    </span>
                    <span className="mt-1.5 flex items-center gap-2 text-xs text-fg-3">
                      <Avatar person={item.author} size="sm" />
                      <span className="truncate">{item.author?.login}</span>
                      {stack && (
                        <span className="inline-flex items-center gap-[3px]" data-pips={stack.length} data-tip={`${item.stack?.index ?? "?"} of ${item.stack?.size ?? stack.length} in a stack`}>
                          {stack.slice(0, 10).map((m) => (
                            <i key={m.id} className={cx("h-1.5 rounded-full", m.id === item.id ? "w-3.5" : "w-1.5", TONE_BG[itemReadiness(m).tone], m.id !== item.id && "opacity-60")} />
                          ))}
                        </span>
                      )}
                      <span className="ml-auto flex shrink-0 items-center gap-2">
                        {commentsOf(item)}
                        <ChecksDot checks={item.checks} />
                        <span className="tabular">{agoOf(item)}</span>
                      </span>
                    </span>
                  </ItemLink>
                </div>
              );
            })
          )}
          <div className="mt-6 flex justify-center gap-4 text-xs text-fg-3">
            <span className="inline-flex items-center gap-1"><Kbd>j</Kbd><Kbd>k</Kbd> move</span>
            <span className="inline-flex items-center gap-1"><Kbd>↵</Kbd> open</span>
          </div>
        </nav>
        <PreviewPanel item={nav.current} className="min-w-0 flex-1" />
      </div>
    </div>
  );
}
