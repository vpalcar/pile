// Split pane: the list on the left, the selected PR's details on the right, so you can
// triage a whole inbox without opening anything. Enter (or double-click) opens it fully.
import { useMemo } from "react";
import { itemReadiness } from "../../../lib/status";
import { navigate } from "../../../lib/util";
import { Avatar, ChecksDot, cx } from "../../ui";
import { PreviewPanel } from "../Preview";
import { agoOf, commentsOf, ItemLink, labelOf, Loading, Nothing, TONE_BG, useEntries, useListNav, type VariantProps } from "../shared";
import { BUCKET_ORDER, BUCKET_TITLES, byUrgency } from "../triage";

export default function SplitPage({ inbox, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const sections = useMemo(() => BUCKET_ORDER.map((bucket) => ({ bucket, entries: entries.filter((e) => e.bucket === bucket).sort(byUrgency) })).filter((s) => s.entries.length > 0), [entries]);
  const nav = useListNav(sections.flatMap((s) => s.entries.map((e) => e.item)));

  return (
    <div data-page="inbox" data-variant="split" data-partial={inbox?.partial ? "" : undefined} className="flex h-[calc(100vh-var(--topbar-h))] min-h-[420px]">
      <nav className="w-[400px] shrink-0 overflow-y-auto border-r border-line pb-6" aria-label="Pull requests">
        {loading && !inbox ? (
          <div className="p-4">
            <Loading />
          </div>
        ) : entries.length === 0 ? (
          <div className="p-4">
            <Nothing onSearch={onSearch} />
          </div>
        ) : (
          sections.map(({ bucket, entries: list }) => (
            <section key={bucket} data-section={bucket}>
              <h2 className="sticky top-0 z-10 flex h-8 items-center gap-2 border-b border-line bg-bg px-4 text-xs font-semibold text-fg-2">
                {BUCKET_TITLES[bucket]}
                <span className="font-normal text-fg-3 tabular">{list.length}</span>
              </h2>
              {list.map(({ item }) => {
                const status = itemReadiness(item);
                const active = nav.current?.id === item.id;
                return (
                  <ItemLink
                    key={item.id}
                    item={item}
                    onPick={nav.select}
                    onDoubleClick={() => navigate(item.ref)}
                    className={cx("flex items-start gap-3 border-b border-line px-4 py-2.5 text-fg", active ? "bg-accent-soft shadow-[inset_2px_0_0_var(--accent)]" : "hover:bg-hover")}
                  >
                    <i className={cx("mt-[7px] size-2 shrink-0 rounded-full", TONE_BG[status.tone])} data-tip={status.label} />
                    <span className="grid min-w-0 flex-1 gap-1">
                      <span className="truncate text-[13px] font-medium leading-5">{item.title}</span>
                      <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
                        <span className="tabular">{labelOf(item)}</span>
                        <Avatar person={item.author} size="sm" />
                        <span className="truncate">{item.author?.login}</span>
                        <span className="ml-auto flex shrink-0 items-center gap-2">
                          {commentsOf(item)}
                          <ChecksDot checks={item.checks} />
                          <span className="tabular">{agoOf(item)}</span>
                        </span>
                      </span>
                    </span>
                  </ItemLink>
                );
              })}
            </section>
          ))
        )}
      </nav>
      <PreviewPanel item={nav.current} className="min-w-0 flex-1" />
    </div>
  );
}
