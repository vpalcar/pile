// A dense triage table: one line per PR, every column sortable. For people who scan
// a long list and want to rank it their own way (by size, by age, by who asked).
import { useMemo } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import type { InboxGroup, InboxItem } from "../../../api";
import { itemReadiness } from "../../../lib/status";
import { usePersisted, useShortcuts } from "../../../lib/util";
import { Avatar, ChecksDot, cx, PRStateIcon, StatusBadge } from "../../ui";
import { agoOf, commentsOf, Hints, ItemLink, labelOf, Loading, Nothing, Page, PageHeader, useEntries, useListNav, type VariantProps } from "../shared";
import { byUrgency } from "../triage";

type Column = "status" | "title" | "author" | "stack" | "comments" | "size" | "updated";
interface Sort {
  by: Column;
  desc: boolean;
}

const COLUMNS: Array<{ id: Column; label: string; width: string; align?: "right" }> = [
  { id: "title", label: "Pull request", width: "minmax(0,1fr)" },
  { id: "author", label: "Author", width: "120px" },
  { id: "status", label: "Status", width: "148px" },
  { id: "stack", label: "Stack", width: "56px", align: "right" },
  { id: "comments", label: "Talk", width: "52px", align: "right" },
  { id: "size", label: "Size", width: "72px", align: "right" },
  { id: "updated", label: "Updated", width: "72px", align: "right" },
];
const GRID = `24px ${COLUMNS.map((c) => c.width).join(" ")} 12px`;

const FILTERS: Array<[InboxGroup["id"] | "all", string]> = [
  ["all", "All"],
  ["needs_review", "Needs review"],
  ["mine", "Yours"],
  ["local", "Local"],
];

const value = (item: InboxItem, by: Column): string | number => {
  switch (by) {
    case "status":
      return itemReadiness(item).rank;
    case "title":
      return item.title.toLowerCase();
    case "author":
      return item.author?.login ?? "~";
    case "stack":
      return item.stack?.size ?? 0;
    case "comments":
      return item.comments;
    case "size":
      return (item.additions ?? 0) + (item.deletions ?? 0);
    case "updated":
      return item.updatedAt ?? "";
  }
};

export default function TablePage({ inbox, session, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const [filter, setFilter] = usePersisted<InboxGroup["id"] | "all">("pile:inbox-table-filter", "all");
  const [sort, setSort] = usePersisted<Sort | null>("pile:inbox-table-sort", null);

  const rows = useMemo(() => {
    const shown = entries.filter((e) => filter === "all" || e.group === filter);
    if (!sort) return shown.sort(byUrgency).map((e) => e.item);
    return shown
      .map((e) => e.item)
      .sort((a, b) => {
        const [x, y] = [value(a, sort.by), value(b, sort.by)];
        return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1);
      });
  }, [entries, filter, sort]);
  const nav = useListNav(rows);
  const counts = (id: InboxGroup["id"] | "all") => entries.filter((e) => id === "all" || e.group === id).length;

  // Click a header to sort; again to flip it; a third time to go back to by-urgency.
  const sortBy = (by: Column) => {
    const first = by === "updated" || by === "size" || by === "comments" || by === "stack";
    setSort(!sort || sort.by !== by ? { by, desc: first } : sort.desc === first ? { by, desc: !first } : null);
  };
  useShortcuts(Object.fromEntries(FILTERS.map(([id], i) => [String(i + 1), () => setFilter(id)])), []);

  return (
    <Page name="table" inbox={inbox} wide>
      <PageHeader session={session} title="Triage">
        {rows.length} {rows.length === 1 ? "pull request" : "pull requests"}, {sort ? `sorted by ${COLUMNS.find((c) => c.id === sort.by)?.label.toLowerCase()}` : "most urgent first"}. Click a column to sort.
      </PageHeader>

      <div className="mb-3 inline-flex items-center gap-0.5 rounded-[10px] border border-line bg-panel p-[3px]" role="tablist">
        {FILTERS.map(([id, label], i) => (
          <button
            key={id}
            role="tab"
            aria-selected={filter === id}
            onClick={() => setFilter(id)}
            data-kbd={String(i + 1)}
            className={cx("inline-flex h-7 items-center gap-2 rounded-[7px] px-3 font-medium leading-none", filter === id ? "bg-active text-fg shadow-[0_0_0_1px_var(--border-2)]" : "text-fg-2 hover:text-fg")}
          >
            {label}
            <span className="text-[11px] text-fg-3 tabular">{counts(id)}</span>
          </button>
        ))}
      </div>

      {loading && !inbox ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Nothing onSearch={onSearch} />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-panel" role="table" aria-rowcount={rows.length}>
          <div role="row" className="grid h-9 items-center gap-x-3 border-b border-line bg-panel-2 px-3 text-xs font-medium text-fg-3" style={{ gridTemplateColumns: GRID }}>
            <span />
            {COLUMNS.map((c) => {
              const on = sort?.by === c.id;
              return (
                <button
                  key={c.id}
                  role="columnheader"
                  aria-sort={on ? (sort!.desc ? "descending" : "ascending") : "none"}
                  onClick={() => sortBy(c.id)}
                  className={cx("-mx-1.5 inline-flex h-6 items-center gap-1 rounded-md px-1.5 hover:bg-hover hover:text-fg-2", c.align === "right" && "justify-end", on && "text-fg")}
                >
                  {c.label}
                  {on ? sort!.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} /> : <ChevronsUpDown size={11} className="opacity-50" />}
                </button>
              );
            })}
            <span />
          </div>
          {rows.map((item) => {
            const active = nav.current?.id === item.id;
            const total = (item.additions ?? 0) + (item.deletions ?? 0);
            return (
              <ItemLink
                key={item.id}
                item={item}
                onSelect={nav.select}
                role="row"
                style={{ gridTemplateColumns: GRID }}
                className={cx("grid h-9 items-center gap-x-3 border-b border-line px-3 text-[13px] text-fg last:border-b-0", active ? "bg-accent-soft" : "hover:bg-hover")}
              >
                <PRStateIcon state={item.state} size={14} />
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-xs text-fg-3 tabular">{labelOf(item)}</span>
                  <span className="truncate font-medium">{item.title}</span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-fg-2">
                  <Avatar person={item.author} size="sm" />
                  <span className="truncate">{item.author?.login ?? "you"}</span>
                </span>
                <span className="flex items-center gap-2">
                  <StatusBadge status={itemReadiness(item)} size="sm" />
                  <ChecksDot checks={item.checks} />
                </span>
                <span className="text-right text-xs text-fg-3 tabular">{item.stack ? `${item.stack.index}/${item.stack.size}` : ""}</span>
                <span className="flex justify-end">{commentsOf(item)}</span>
                <span className="text-right text-xs text-fg-3 tabular">{item.additions === null ? "" : total.toLocaleString()}</span>
                <span className="text-right text-xs text-fg-3 tabular">{agoOf(item)}</span>
                <span />
              </ItemLink>
            );
          })}
        </div>
      )}
      <Hints hints={[[["j", "k"], "move"], [["↵"], "open"], [["1–4"], "filter"], [["/"], "search"]]} />
    </Page>
  );
}

