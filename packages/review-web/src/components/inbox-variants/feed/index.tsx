// An activity feed: everything open, newest change first, with what the change was.
// For coming back after a while and asking "what happened?".
import { useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { CircleDot, GitCommitHorizontal, MessageSquare, ShieldCheck, ShieldX } from "lucide-react";
import type { Detail, InboxItem, TimelineEntry } from "../../../api";
import { api } from "../../../lib/client";
import { keys } from "../../../lib/queries";
import { itemReadiness } from "../../../lib/status";
import { plural } from "../../../lib/util";
import { Avatar, ChecksDot, cx, StatusBadge } from "../../ui";
import { agoOf, Hints, ItemLink, labelOf, Loading, Nothing, Page, PageHeader, TONE_TEXT, useEntries, useListNav, type VariantProps } from "../shared";
import type { Entry } from "../triage";

/** Each of these asks for the PR's page once (the server caches it), to say what the change was. */
const DESCRIBED = 12;
const FIRST_SHOWN = 30;

export default function FeedPage({ inbox, session, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => [...entries].sort((a, b) => (b.item.updatedAt ?? "").localeCompare(a.item.updatedAt ?? "")), [entries]);
  const shown = all ? sorted : sorted.slice(0, FIRST_SHOWN);
  const nav = useListNav(shown.map((e) => e.item));
  const details = useQueries({
    queries: sorted.slice(0, DESCRIBED).map((e) => ({ queryKey: keys.detail(e.item.ref), queryFn: () => api.detail(e.item.ref, false), staleTime: 30_000 })),
  });
  const detailOf = (id: string): Detail | undefined => details[sorted.slice(0, DESCRIBED).findIndex((e) => e.item.id === id)]?.data;

  const days = useMemo(() => {
    const result: Array<{ day: string; entries: Entry[] }> = [];
    for (const e of shown) {
      const day = dayLabel(e.item.updatedAt);
      if (result.at(-1)?.day === day) result.at(-1)!.entries.push(e);
      else result.push({ day, entries: [e] });
    }
    return result;
  }, [shown]);

  return (
    <Page name="feed" inbox={inbox}>
      <PageHeader session={session} title="Activity">
        {sorted.length ? `${plural(sorted.length, "pull request")}, latest change first.` : "Nothing yet."}
      </PageHeader>
      {loading && !inbox ? (
        <Loading />
      ) : sorted.length === 0 ? (
        <Nothing onSearch={onSearch} />
      ) : (
        <ol className="relative ml-[7px]">
          {days.map(({ day, entries: list }) => (
            <li key={day} className="mb-6" data-day={day}>
              <h2 className="-ml-[7px] mb-3 text-[12.5px] font-semibold">{day}</h2>
              <ul className="border-l border-line-2">
                {list.map((entry) => {
                  const change = describe(entry.item, detailOf(entry.item.id));
                  const active = nav.current?.id === entry.item.id;
                  return (
                    <li key={entry.item.id} className="relative pb-3 pl-6 last:pb-0">
                      <span className="absolute -left-[5px] top-4 grid size-[9px] place-items-center rounded-full bg-bg ring-4 ring-bg">
                        <i className={cx("size-[9px] rounded-full border-2 bg-bg", active ? "border-accent bg-accent" : "border-fg-4")} />
                      </span>
                      <ItemLink item={entry.item} onSelect={nav.select} className={cx("block rounded-xl border px-4 py-3 text-fg", active ? "border-accent/50 bg-accent-soft" : "border-line bg-panel hover:border-line-2 hover:bg-panel-2")}>
                        <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
                          <Avatar person={change.who ?? entry.item.author} size="sm" />
                          <span className="min-w-0 truncate">
                            <b className="font-medium text-fg">{(change.who ?? entry.item.author)?.login ?? "Someone"}</b> {change.verb}
                          </span>
                          <span className="ml-auto shrink-0 text-xs text-fg-3 tabular" data-tip={entry.item.updatedAt ?? undefined}>
                            {agoOf(entry.item)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <change.icon size={14} className={cx("shrink-0", TONE_TEXT[change.tone])} />
                          <span className="shrink-0 text-xs text-fg-3 tabular">{labelOf(entry.item)}</span>
                          <span className="truncate text-sm font-medium">{entry.item.title}</span>
                        </div>
                        {change.quote && <p className="mt-1.5 line-clamp-2 border-l-2 border-line-2 pl-3 text-[13px] text-fg-2">{change.quote}</p>}
                        <div className="mt-2 flex items-center gap-3">
                          <StatusBadge status={itemReadiness(entry.item)} size="sm" />
                          <ChecksDot checks={entry.item.checks} />
                        </div>
                      </ItemLink>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
          {!all && sorted.length > FIRST_SHOWN && (
            <button className="ml-6 inline-flex h-9 items-center rounded-lg px-3 text-[12.5px] text-fg-2 hover:bg-hover hover:text-fg" onClick={() => setAll(true)}>
              Show {sorted.length - FIRST_SHOWN} older
            </button>
          )}
        </ol>
      )}
      <Hints hints={[[["j", "k"], "move"], [["↵"], "open"], [["/"], "search"]]} />
    </Page>
  );
}

const dayLabel = (iso: string | null) => {
  if (!iso) return "Earlier";
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86_400_000);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : new Date(iso).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
};

const plain = (html: string | null) => (html ? (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim() : "");

interface Change {
  who: InboxItem["author"];
  verb: string;
  quote: string | null;
  icon: typeof CircleDot;
  tone: "green" | "red" | "amber" | "blue" | "purple" | "gray";
}

/**
 * What the latest change was: the PR's last comment, review or commit when its page is
 * loaded, otherwise what its status says (the inbox only knows how things stand now).
 */
function describe(item: InboxItem, detail: Detail | undefined): Change {
  const last: TimelineEntry | undefined = detail?.timeline.at(-1);
  if (last?.kind === "review") {
    const verdict = last.reviewState === "approved" ? "approved" : last.reviewState === "changes_requested" ? "asked for changes on" : "reviewed";
    return { who: last.author, verb: verdict, quote: plain(last.bodyHtml) || null, icon: last.reviewState === "approved" ? ShieldCheck : last.reviewState === "changes_requested" ? ShieldX : MessageSquare, tone: last.reviewState === "approved" ? "green" : last.reviewState === "changes_requested" ? "red" : "blue" };
  }
  if (last?.kind === "comment") return { who: last.author, verb: "commented on", quote: plain(last.bodyHtml) || null, icon: MessageSquare, tone: "blue" };
  if (last?.kind === "commit") return { who: last.author ?? item.author, verb: "pushed to", quote: (last.message ?? "").split("\n")[0] || null, icon: GitCommitHorizontal, tone: "gray" };
  const status = itemReadiness(item);
  return { who: item.author, verb: "updated", quote: status.detail.replace(/`/g, ""), icon: CircleDot, tone: status.tone };
}
