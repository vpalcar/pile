// Stack-centric: each stack is drawn as the chain it is, from the trunk up, with every
// PR's status on its node. Branching stacks fork. Loose PRs sit in one list below.
import { useMemo } from "react";
import { GitBranch } from "lucide-react";
import type { InboxItem } from "../../../api";
import { itemReadiness, type Tone } from "../../../lib/status";
import { plural } from "../../../lib/util";
import { Avatar, ChecksDot, cx, StatusBadge } from "../../ui";
import { agoOf, Hints, ItemLink, labelOf, Loading, Nothing, Page, PageHeader, TONE_BG, TONE_TEXT, useEntries, useListNav, type VariantProps } from "../shared";
import { chainsOf, walk, type ChainNode } from "../triage";

export default function ChainsPage({ inbox, session, loading, onSearch }: VariantProps) {
  const entries = useEntries(inbox);
  const { stacks, loose } = useMemo(() => {
    const roots = chainsOf(entries);
    return { stacks: roots.filter((r) => r.children.length > 0), loose: roots.filter((r) => r.children.length === 0).map((r) => r.entry) };
  }, [entries]);
  // j / k follow the page: each chain from its first PR up, then the loose ones.
  const order = useMemo(() => [...stacks.flatMap(walk), ...loose].map((e) => e.item), [stacks, loose]);
  const nav = useListNav(order);
  const active = nav.current?.id;

  return (
    <Page name="chains" inbox={inbox}>
      <PageHeader session={session} title="Stacks">
        {plural(stacks.length, "stack")} in flight, {plural(loose.length, "loose PR")}.
      </PageHeader>
      {loading && !inbox ? (
        <Loading />
      ) : entries.length === 0 ? (
        <Nothing onSearch={onSearch} />
      ) : (
        <div className="flex flex-col gap-4">
          {stacks.map((root) => {
            const members = walk(root);
            // By label, so "Changes requested" and "Checks failing" count apart.
            const tally = [...members.reduce((m, e) => {
              const s = itemReadiness(e.item);
              return m.set(s.label, { tone: s.tone, rank: s.rank, n: (m.get(s.label)?.n ?? 0) + 1 });
            }, new Map<string, { tone: Tone; rank: number; n: number }>())].sort((a, b) => a[1].rank - b[1].rank);
            const first = root.entry.item;
            return (
              <section key={first.id} className="rounded-2xl border border-line bg-panel/60" data-stack={members.length}>
                <header className="flex h-11 items-center gap-3 border-b border-line px-4 text-[13px]">
                  <GitBranch size={14} className="shrink-0 text-fg-3" />
                  <span className="font-medium">{members.length} PRs</span>
                  <span className="text-fg-3">
                    on <code className="text-[11.5px] text-fg-2">{first.base}</code>
                  </span>
                  <span className="flex-1" />
                  <span className="flex items-center gap-3 text-xs text-fg-3">
                    {tally.map(([label, { tone, n }]) => (
                      <span key={label} className="inline-flex items-center gap-1.5">
                        <i className={cx("size-2 rounded-full", TONE_BG[tone])} />
                        {n} {label.toLowerCase()}
                      </span>
                    ))}
                  </span>
                </header>
                <div className="overflow-x-auto p-4">
                  <div className="flex items-center gap-0">
                    <span className="grid h-8 shrink-0 place-items-center rounded-lg border border-dashed border-line-2 px-2.5 font-mono text-[11.5px] text-fg-3">{first.base}</span>
                    <Link />
                    <Branch node={root} active={active} onSelect={nav.select} />
                  </div>
                </div>
              </section>
            );
          })}

          {loose.length > 0 && (
            <section className="rounded-2xl border border-line bg-panel/60">
              <h2 className="flex h-10 items-center border-b border-line px-4 text-[13px] font-medium">
                Not stacked <span className="ml-2 font-normal text-fg-3 tabular">{loose.length}</span>
              </h2>
              <div className="grid gap-px p-1.5">
                {loose.map((e) => (
                  <ItemLink key={e.item.id} item={e.item} onSelect={nav.select} className={cx("flex h-9 items-center gap-3 rounded-lg px-2.5 text-[13px] text-fg", active === e.item.id ? "bg-accent-soft" : "hover:bg-hover")}>
                    <i className={cx("size-2 shrink-0 rounded-full", TONE_BG[itemReadiness(e.item).tone])} />
                    <span className="w-14 shrink-0 text-xs text-fg-3 tabular">{labelOf(e.item)}</span>
                    <span className="truncate">{e.item.title}</span>
                    <span className="ml-auto flex shrink-0 items-center gap-3">
                      <StatusBadge status={itemReadiness(e.item)} size="sm" />
                      <span className="w-8 text-right text-xs text-fg-3 tabular">{agoOf(e.item)}</span>
                    </span>
                  </ItemLink>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
      <Hints hints={[[["j", "k"], "move along the chains"], [["↵"], "open"], [["/"], "search"]]} />
    </Page>
  );
}

/** The line between two nodes. */
const Link = () => <i className="h-px w-5 shrink-0 bg-line-3" aria-hidden />;

/** A node, and what's built on it: one child continues the line, several fork. */
function Branch({ node, active, onSelect }: { node: ChainNode; active: string | undefined; onSelect: (i: InboxItem) => void }) {
  const { children } = node;
  return (
    <div className="flex items-center">
      <Node item={node.entry.item} active={active === node.entry.item.id} onSelect={onSelect} />
      {children.length === 1 && (
        <>
          <Link />
          <Branch node={children[0]} active={active} onSelect={onSelect} />
        </>
      )}
      {children.length > 1 && (
        <>
          <Link />
          <div className="flex flex-col gap-2 border-l border-line-3 py-2 pl-0">
            {children.map((child) => (
              <div key={child.entry.item.id} className="flex items-center">
                <Link />
                <Branch node={child} active={active} onSelect={onSelect} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Node({ item, active, onSelect }: { item: InboxItem; active: boolean; onSelect: (i: InboxItem) => void }) {
  const status = itemReadiness(item);
  return (
    <ItemLink
      item={item}
      onSelect={onSelect}
      data-tip={status.detail.replace(/`/g, "")}
      className={cx("block w-[188px] shrink-0 rounded-xl border p-2.5 text-fg transition-colors", active ? "border-accent/60 bg-accent-soft" : "border-line bg-panel hover:border-line-2 hover:bg-panel-2")}
    >
      <div className="flex items-center gap-1.5 text-[11px] text-fg-3">
        <i className={cx("size-2 shrink-0 rounded-full", TONE_BG[status.tone])} />
        <span className={cx("font-medium", TONE_TEXT[status.tone])}>{status.label}</span>
        <span className="flex-1" />
        <ChecksDot checks={item.checks} />
        <span className="tabular">{labelOf(item)}</span>
      </div>
      <div className="mt-1.5 line-clamp-2 min-h-8 text-[12.5px] font-medium leading-4">{item.title}</div>
      <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-3">
        <Avatar person={item.author} size="sm" />
        <span className="truncate">{item.author?.login}</span>
        <span className="ml-auto tabular">{agoOf(item)}</span>
      </div>
    </ItemLink>
  );
}
