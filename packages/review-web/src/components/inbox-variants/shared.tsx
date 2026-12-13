import { useEffect, useMemo, type AnchorHTMLAttributes, type ReactNode } from "react";
import { MessageSquare } from "lucide-react";
import type { Inbox, InboxItem, Session } from "../../api";
import { prefetchDetail } from "../../lib/queries";
import type { Tone } from "../../lib/status";
import { navigate, timeAgo, usePersisted, useNow, useShortcuts, plural } from "../../lib/util";
import { cx, Kbd } from "../ui";
import { entriesOf, type Entry } from "./triage";

/** What every inbox design receives: the same as the current inbox. */
export interface VariantProps {
  inbox: Inbox | undefined;
  session: Session | undefined;
  loading: boolean;
  onSearch: () => void;
}

/** Tailwind needs whole class names, so each tone's colors are spelled out. */
export const TONE_TEXT: Record<Tone, string> = { green: "text-ok", red: "text-bad", amber: "text-warn", blue: "text-accent", purple: "text-merged", gray: "text-fg-3" };
export const TONE_BG: Record<Tone, string> = { green: "bg-ok", red: "bg-bad", amber: "bg-warn", blue: "bg-accent", purple: "bg-merged", gray: "bg-line-3" };

export const hrefOf = (item: InboxItem) => (item.ref.kind === "pr" ? `#/pr/${item.ref.number}` : `#/branch/${encodeURIComponent(item.ref.name)}`);
export const labelOf = (item: InboxItem) => (item.ref.kind === "pr" ? `#${item.ref.number}` : item.branch);
export const agoOf = (item: InboxItem) => timeAgo(item.updatedAt).replace(" ago", "").replace("just now", "now");

/** The inbox's items for a design, once each. Re-renders each minute so times stay fresh. */
export function useEntries(inbox: Inbox | undefined): Entry[] {
  useNow();
  return useMemo(() => entriesOf(inbox), [inbox]);
}

/**
 * j / k and the arrows move a cursor through `items` (in the order they're shown),
 * Enter or o opens it. The cursor is shared with the current inbox, so switching
 * designs keeps your place.
 */
export function useListNav(items: InboxItem[], { onMove }: { onMove?: (item: InboxItem) => void } = {}) {
  const [cursor, setCursor] = usePersisted<string | null>("pile:inbox-cursor", null);
  const index = Math.max(0, items.findIndex((i) => i.id === cursor));
  const current: InboxItem | undefined = items[index];

  // (Keyed on the ids: the list is rebuilt on every render, the first PRs rarely change.)
  const firstIds = items.slice(0, 6).map((i) => i.id).join("\n");
  useEffect(() => {
    items.slice(0, 6).forEach((i) => prefetchDetail(i.ref));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstIds]);
  useEffect(() => {
    document.querySelector(`[data-row="${CSS.escape(current?.id ?? "")}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current?.id]);

  const move = (delta: number) => {
    const next = items[Math.min(items.length - 1, Math.max(0, index + delta))];
    if (!next) return;
    setCursor(next.id);
    prefetchDetail(next.ref);
    onMove?.(next);
  };
  const open = () => current && navigate(current.ref);
  useShortcuts({ j: () => move(1), k: () => move(-1), ArrowDown: () => move(1), ArrowUp: () => move(-1), Enter: open, o: open }, [items, index]);

  return { current, index, select: (item: InboxItem) => setCursor(item.id) };
}

/** A link to a PR or branch that opens it on click and warms it on hover. */
export function ItemLink({
  item,
  onSelect,
  onPick,
  children,
  className,
  ...rest
}: {
  item: InboxItem;
  /** Hovering puts the cursor here. */
  onSelect?: (item: InboxItem) => void;
  /** Click does this instead of opening the PR (a list that previews it beside itself). */
  onPick?: (item: InboxItem) => void;
  children: ReactNode;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "onSelect">) {
  return (
    <a
      data-row={item.id}
      href={hrefOf(item)}
      className={cx("no-underline", className)}
      {...rest}
      onClick={(e) => {
        e.preventDefault();
        if (onPick) onPick(item);
        else navigate(item.ref);
      }}
      onMouseEnter={() => {
        onSelect?.(item);
        prefetchDetail(item.ref);
      }}
    >
      {children}
    </a>
  );
}

/** The page's frame. Every design's root has data-page="inbox", as the current one does. */
export function Page({ name, inbox, children, wide }: { name: string; inbox: Inbox | undefined; children: ReactNode; wide?: boolean }) {
  return (
    <div data-page="inbox" data-variant={name} data-partial={inbox?.partial ? "" : undefined} className={cx("mx-auto px-8 pb-20 pt-9", wide ? "max-w-[1360px]" : "max-w-[1100px]")}>
      {children}
    </div>
  );
}

export function PageHeader({ session, title, children }: { session: Session | undefined; title: string; children?: ReactNode }) {
  return (
    <header className="mb-6">
      <div className="font-mono text-[11.5px] leading-3 text-fg-3">{session?.repo ? `${session.repo.owner} / ${session.repo.name}` : "Local repository"}</div>
      <h1 className="mb-1.5 mt-2.5 text-[26px] font-semibold leading-8 tracking-[-0.03em]">{title}</h1>
      {children && <p className="max-w-[72ch] text-sm text-fg-2 text-pretty">{children}</p>}
    </header>
  );
}

export const commentsOf = (item: InboxItem) =>
  item.comments > 0 ? (
    <span className="inline-flex items-center gap-1 text-xs text-fg-3 tabular" data-tip={plural(item.comments, "comment")}>
      <MessageSquare size={12} />
      {item.comments}
    </span>
  ) : null;

export function Loading() {
  return (
    <div className="flex flex-col gap-2" aria-busy>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-14 rounded-xl border border-line bg-panel px-4 py-3.5">
          <span className="skeleton block h-3" style={{ width: `${55 - i * 8}%` }} />
          <span className="skeleton mt-2 block h-2.5 w-1/4" />
        </div>
      ))}
    </div>
  );
}

export function Nothing({ onSearch, children = "Nothing in your inbox." }: { onSearch: () => void; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed border-line-2 px-6 py-12 text-center text-fg-2" data-empty>
      {children}
      <button className="mt-3 inline-flex h-8 items-center gap-2 rounded-lg px-2.5 text-[12.5px] text-fg-2 hover:bg-hover hover:text-fg" onClick={onSearch}>
        Search all PRs <Kbd>/</Kbd>
      </button>
    </div>
  );
}

export function Hints({ hints }: { hints: Array<[string[], string]> }) {
  return (
    <footer className="mt-10 flex flex-wrap justify-center gap-5 text-xs text-fg-3">
      {hints.map(([keys, label]) => (
        <span key={label} className="inline-flex items-center gap-1">
          {keys.map((k) => (
            <Kbd key={k}>{k}</Kbd>
          ))}
          <span className="ml-0.5">{label}</span>
        </span>
      ))}
    </footer>
  );
}
