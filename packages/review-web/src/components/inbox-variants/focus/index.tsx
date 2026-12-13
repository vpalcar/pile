// Focus mode: only what needs you right now, as big cards with one action each. Everything
// that's waiting on someone else is folded into a single line you can open if you want to.
import { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, PartyPopper } from "lucide-react";
import { itemReadiness } from "../../../lib/status";
import { plural } from "../../../lib/util";
import { Avatar, buttonClass, ChecksDot, cx, DiffStat, Kbd, StatusBadge } from "../../ui";
import { agoOf, commentsOf, Hints, ItemLink, labelOf, Loading, Page, PageHeader, TONE_BG, useEntries, useListNav, type VariantProps } from "../shared";
import { ACTION, BUCKET_TITLES, byUrgency, countBuckets, NEEDS_ME, reasonFor, type Entry } from "../triage";

const ACCENT: Record<Entry["bucket"], string> = { fix: "bg-bad", review: "bg-accent", ready: "bg-ok", waiting: "bg-line-3", draft: "bg-line-3" };

export default function FocusPage({ inbox, session, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const [showRest, setShowRest] = useState(false);
  const { now, rest } = useMemo(() => {
    const sorted = [...entries].sort(byUrgency);
    return { now: sorted.filter((e) => NEEDS_ME.includes(e.bucket)), rest: sorted.filter((e) => !NEEDS_ME.includes(e.bucket)) };
  }, [entries]);
  // j / k only visit what's on screen.
  const shown = showRest ? [...now, ...rest] : now;
  const nav = useListNav(shown.map((e) => e.item));
  const counts = countBuckets(entries);

  return (
    <Page name="focus" inbox={inbox}>
      <PageHeader session={session} title={now.length ? "What needs you now" : "You're clear"}>
        {loading && !inbox
          ? "Loading pull requests…"
          : now.length
            ? [counts.fix && `${plural(counts.fix, "change")} to make`, counts.review && `${plural(counts.review, "review")} to give`, counts.ready && `${plural(counts.ready, "PR")} ready to merge`].filter(Boolean).join(", ") + "."
            : "Nothing is waiting on you."}
      </PageHeader>

      {loading && !inbox ? (
        <Loading />
      ) : (
        <div className="mx-auto flex max-w-[780px] flex-col gap-4">
          {now.length === 0 && (
            <div className="flex flex-col items-center rounded-2xl border border-dashed border-line-2 px-6 py-14 text-center" data-empty>
              <PartyPopper size={22} className="mb-3 text-fg-3" />
              <div className="font-medium">Nothing needs you right now.</div>
              <button className="mt-3 text-[12.5px] text-fg-2 hover:text-fg" onClick={onSearch}>
                Search all PRs <Kbd>/</Kbd>
              </button>
            </div>
          )}
          {now.map((entry) => (
            <Card key={entry.item.id} entry={entry} active={nav.current?.id === entry.item.id} onSelect={nav.select} />
          ))}

          {rest.length > 0 && (
            <>
              <button
                className="mt-2 inline-flex h-9 items-center justify-center gap-2 rounded-xl text-[13px] text-fg-2 hover:bg-hover hover:text-fg"
                aria-expanded={showRest}
                onClick={() => setShowRest((s) => !s)}
                data-more
              >
                <ChevronDown size={14} className={cx("transition-transform", showRest && "rotate-180")} />
                {showRest ? "Hide the rest" : `${counts.waiting ? `${counts.waiting} waiting on others` : ""}${counts.waiting && counts.draft ? ", " : ""}${counts.draft ? plural(counts.draft, "draft") : ""}`}
              </button>
              {showRest && rest.map((entry) => <Quiet key={entry.item.id} entry={entry} active={nav.current?.id === entry.item.id} onSelect={nav.select} />)}
            </>
          )}
        </div>
      )}
      <Hints hints={[[["j", "k"], "next card"], [["↵"], "do it"], [["/"], "search"]]} />
    </Page>
  );
}

function Card({ entry, active, onSelect }: { entry: Entry; active: boolean; onSelect: (i: Entry["item"]) => void }) {
  const { item, bucket } = entry;
  return (
    <ItemLink
      item={item}
      onSelect={onSelect}
      className={cx(
        "relative block overflow-hidden rounded-2xl border bg-panel p-6 pl-7 text-fg transition-[border-color,background] duration-150",
        active ? "border-accent/50 bg-accent-soft" : "border-line hover:border-line-2",
      )}
    >
      <i className={cx("absolute inset-y-0 left-0 w-1.5", ACCENT[bucket])} aria-hidden />
      <div className="flex items-center gap-2 text-xs text-fg-3">
        <span className="font-medium text-fg-2">{BUCKET_TITLES[bucket]}</span>
        <span className="text-fg-4">·</span>
        <span className="tabular">{labelOf(item)}</span>
        <span className="text-fg-4">·</span>
        <span className="tabular">{agoOf(item)}</span>
      </div>
      <h2 className="mb-1.5 mt-2 text-[21px] font-semibold leading-tight tracking-[-0.022em] text-balance">{item.title}</h2>
      <p className="text-[13.5px] text-fg-2">{reasonFor(entry)}</p>
      <div className="mt-5 flex items-center gap-4">
        <span className={cx(buttonClass({ variant: bucket === "ready" ? "success" : "primary" }), "!h-9 !px-4 !text-[13.5px]")}>
          {ACTION[bucket]}
          <ArrowRight size={14} />
        </span>
        {active && <Kbd>↵</Kbd>}
        <span className="flex-1" />
        <span className="flex items-center gap-3 text-xs text-fg-3">
          {item.author && (
            <span className="inline-flex items-center gap-1.5">
              <Avatar person={item.author} size="sm" />
              {item.author.login}
            </span>
          )}
          {commentsOf(item)}
          <DiffStat additions={item.additions} deletions={item.deletions} />
          <ChecksDot checks={item.checks} />
        </span>
      </div>
    </ItemLink>
  );
}

/** A PR that isn't yours to move: one quiet line. */
function Quiet({ entry, active, onSelect }: { entry: Entry; active: boolean; onSelect: (i: Entry["item"]) => void }) {
  const { item } = entry;
  const status = itemReadiness(item);
  return (
    <ItemLink item={item} onSelect={onSelect} className={cx("flex h-11 items-center gap-3 rounded-xl border px-4 text-[13px] text-fg-2", active ? "border-accent/50 bg-accent-soft" : "border-line bg-panel/60 hover:bg-hover")}>
      <i className={cx("size-2 shrink-0 rounded-full", TONE_BG[status.tone])} />
      <span className="shrink-0 text-xs text-fg-3 tabular">{labelOf(item)}</span>
      <span className="truncate text-fg">{item.title}</span>
      <span className="ml-auto shrink-0">
        <StatusBadge status={status} size="sm" />
      </span>
    </ItemLink>
  );
}
