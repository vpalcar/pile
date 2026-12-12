// A board by who has the move: needs your changes, needs your review, ready to merge,
// waiting on others, drafts. Columns scroll on their own; h / l hop between them.
import { useMemo } from "react";
import { Layers } from "lucide-react";
import { Avatar, ChecksDot, cx, DiffStat } from "../../ui";
import { agoOf, commentsOf, Hints, ItemLink, labelOf, Loading, Nothing, Page, PageHeader, TONE_BG, useEntries, useListNav, type VariantProps } from "../shared";
import { BUCKET_ORDER, BUCKET_TITLES, byUrgency, type Bucket, type Entry } from "../triage";
import { itemReadiness } from "../../../lib/status";
import { useShortcuts } from "../../../lib/util";

const HEAD: Record<Bucket, string> = { fix: "bg-bad", review: "bg-accent", ready: "bg-ok", waiting: "bg-fg-4", draft: "bg-fg-4" };

export default function KanbanPage({ inbox, session, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const columns = useMemo(() => BUCKET_ORDER.map((b) => ({ bucket: b, entries: entries.filter((e) => e.bucket === b).sort(byUrgency) })), [entries]);
  // j / k run down a column, then into the next.
  const flat = columns.flatMap((c) => c.entries.map((e) => e.item));
  const nav = useListNav(flat);

  // h / l keep the row's place and hop to the neighbouring column.
  const hop = (delta: number) => {
    const at = columns.findIndex((c) => c.entries.some((e) => e.item.id === nav.current?.id));
    const row = columns[at]?.entries.findIndex((e) => e.item.id === nav.current?.id) ?? 0;
    for (let i = at + delta; i >= 0 && i < columns.length; i += delta) {
      const target = columns[i].entries;
      if (target.length) return nav.select(target[Math.min(row, target.length - 1)].item);
    }
  };
  useShortcuts({ h: () => hop(-1), l: () => hop(1), ArrowLeft: () => hop(-1), ArrowRight: () => hop(1) }, [columns, nav.current?.id]);

  return (
    <Page name="kanban" inbox={inbox} wide>
      <PageHeader session={session} title="Board">
        {entries.length} open, by who has the move.
      </PageHeader>
      {loading && !inbox ? (
        <Loading />
      ) : entries.length === 0 ? (
        <Nothing onSearch={onSearch} />
      ) : (
        <div className="grid grid-cols-5 items-start gap-3 max-[1200px]:grid-cols-[repeat(5,minmax(220px,1fr))] max-[1200px]:overflow-x-auto">
          {columns.map(({ bucket, entries: list }) => (
            <section key={bucket} data-column={bucket} className="flex min-w-0 flex-col rounded-xl border border-line bg-panel/50">
              <h2 className="flex h-9 items-center gap-2 border-b border-line px-3 text-[12.5px] font-semibold">
                <i className={cx("size-2 rounded-full", HEAD[bucket])} />
                {BUCKET_TITLES[bucket]}
                <span className="font-normal text-fg-3 tabular">{list.length}</span>
              </h2>
              <div className="flex max-h-[calc(100vh-300px)] min-h-24 flex-col gap-2 overflow-y-auto p-2">
                {list.length === 0 && <div className="grid h-16 place-items-center text-xs text-fg-4">Empty</div>}
                {list.map((entry) => (
                  <Tile key={entry.item.id} entry={entry} active={nav.current?.id === entry.item.id} onSelect={nav.select} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      <Hints hints={[[["j", "k"], "up and down"], [["h", "l"], "column"], [["↵"], "open"], [["/"], "search"]]} />
    </Page>
  );
}

function Tile({ entry, active, onSelect }: { entry: Entry; active: boolean; onSelect: (i: Entry["item"]) => void }) {
  const { item } = entry;
  const status = itemReadiness(item);
  return (
    <ItemLink
      item={item}
      onSelect={onSelect}
      className={cx("block rounded-lg border p-3 text-fg transition-colors", active ? "border-accent/50 bg-accent-soft" : "border-line bg-panel hover:border-line-2 hover:bg-panel-2")}
    >
      <div className="line-clamp-2 text-[13px] font-medium leading-[18px] tracking-[-0.005em]">{item.title}</div>
      <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-fg-3">
        <i className={cx("size-1.5 shrink-0 rounded-full", TONE_BG[status.tone])} data-tip={status.detail.replace(/`/g, "")} />
        <span className="tabular">{labelOf(item)}</span>
        <span className="text-fg-4">·</span>
        <span className="tabular">{agoOf(item)}</span>
        <span className="flex-1" />
        {item.stack && (
          <span className="inline-flex items-center gap-0.5 tabular" data-tip={`${item.stack.index} of ${item.stack.size} in a stack`}>
            <Layers size={11} />
            {item.stack.index}/{item.stack.size}
          </span>
        )}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Avatar person={item.author} size="sm" />
        <DiffStat additions={item.additions} deletions={item.deletions} />
        <span className="flex-1" />
        {commentsOf(item)}
        <ChecksDot checks={item.checks} />
      </div>
    </ItemLink>
  );
}
