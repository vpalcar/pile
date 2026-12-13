import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, GitBranch, Layers } from "lucide-react";
import type { InboxItem, ReviewerState } from "../../api";
import { fetchDetail, keys } from "../../lib/queries";
import { detailReadiness, entryReadiness, itemReadiness } from "../../lib/status";
import { navigate, timeAgo } from "../../lib/util";
import { Markdown } from "../Markdown";
import { Avatar, Button, CheckIcon, cx, DiffStat, Kbd, PRStateIcon, StatusBadge } from "../ui";
import { labelOf, TONE_BG } from "./shared";

const REVIEWER_TEXT: Record<ReviewerState["state"], string> = {
  approved: "approved",
  changes_requested: "asked for changes",
  commented: "commented",
  pending: "pending",
  dismissed: "dismissed",
  requested: "asked to review",
};

/**
 * The PR's details beside the list: the same detail query the PR page uses (so it's
 * often already loaded, and never overwritten by an older read), without its polling.
 */
export function PreviewPanel({ item, className }: { item: InboxItem | undefined; className?: string }) {
  const { data: detail, isPending } = useQuery({
    queryKey: item ? keys.detail(item.ref) : ["detail", null],
    queryFn: () => fetchDetail(item!.ref),
    enabled: !!item,
    staleTime: 30_000,
  });
  if (!item) return <aside className={cx("grid place-items-center text-sm text-fg-3", className)}>Nothing selected.</aside>;

  // The inbox row is there straight away; the page's own answer replaces it when it lands.
  const status = detail ? detailReadiness(detail) : itemReadiness(item);
  // (Not the required checks listed as "expected": they haven't run.)
  const checks = (detail?.checks ?? []).filter((c) => !c.expected);
  const people = detail?.reviewers ?? [];
  const latest = detail?.timeline.at(-1);
  return (
    <aside className={cx("flex min-h-0 flex-col", className)} data-preview={item.id} aria-busy={isPending}>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-5">
        <div className="flex items-center gap-2 text-xs text-fg-3">
          <PRStateIcon state={detail?.state ?? item.state} size={14} />
          <span className="tabular">{labelOf(item)}</span>
          <span className="text-fg-4">·</span>
          <span>updated {timeAgo(item.updatedAt)}</span>
        </div>
        <h2 className="mb-3 mt-2 text-xl font-semibold leading-snug tracking-[-0.02em] text-balance">{item.title}</h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-fg-2">
          <StatusBadge status={status} />
          {item.author && (
            <span className="inline-flex items-center gap-1.5">
              <Avatar person={item.author} size="sm" />
              {item.author.login}
            </span>
          )}
          <DiffStat additions={detail?.additions ?? item.additions} deletions={detail?.deletions ?? item.deletions} bar />
        </div>
        <div className="mt-3 flex items-center gap-1.5 font-mono text-[11.5px] text-fg-3">
          <GitBranch size={12} className="shrink-0" />
          <span className="truncate">{item.branch}</span>
          <span className="text-fg-4">→</span>
          <span className="truncate">{item.base}</span>
        </div>

        {isPending ? (
          <div className="mt-6 grid gap-2.5">
            <span className="skeleton h-3.5 w-4/5" />
            <span className="skeleton h-3.5 w-3/5" />
            <span className="skeleton h-20 rounded-xl" />
          </div>
        ) : detail ? (
          <>
            {checks.length > 0 && (
              <Section title="Checks" note={`${detail.checksSummary?.passed ?? 0} of ${checks.length} passed`}>
                {checks.slice(0, 6).map((c) => (
                  <div key={`${c.name}/${c.app ?? ""}`} className="flex items-center gap-2 text-[12.5px] text-fg-2">
                    <CheckIcon state={c.state} size={13} />
                    <span className="truncate">{c.name}</span>
                  </div>
                ))}
                {checks.length > 6 && <div className="text-xs text-fg-3">and {checks.length - 6} more</div>}
              </Section>
            )}
            {people.length > 0 && (
              <Section title="Reviewers">
                {people.map((r) => (
                  <div key={r.person.login} className="flex items-center gap-2 text-[12.5px] text-fg-2">
                    <Avatar person={r.person} size="sm" />
                    <span className="text-fg">{r.person.login}</span>
                    <span className="text-fg-3">{REVIEWER_TEXT[r.state]}</span>
                  </div>
                ))}
              </Section>
            )}
            {detail.stack.length > 1 && (
              <Section title="Stack" note={`${detail.stack.length} PRs`}>
                {detail.stack.map((e) => {
                  const s = entryReadiness(e, []);
                  return (
                    <button
                      key={e.branch}
                      className={cx("flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12.5px] hover:bg-hover", e.branch === item.branch ? "text-fg" : "text-fg-2")}
                      onClick={() => navigate(e.ref)}
                    >
                      <i className={cx("size-2 shrink-0 rounded-full", TONE_BG[s.tone])} />
                      <span className="shrink-0 tabular text-fg-3">{e.ref.kind === "pr" ? `#${e.ref.number}` : "local"}</span>
                      <span className="truncate">{e.title}</span>
                      {e.branch === item.branch && <Layers size={11} className="shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </Section>
            )}
            {detail.bodyHtml && (
              <Section title="Description">
                <div className="relative max-h-40 overflow-hidden text-[13px]">
                  <Markdown html={detail.bodyHtml} />
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-bg to-transparent" />
                </div>
              </Section>
            )}
            {detail.files.length > 0 && (
              <Section title="Files" note={`${detail.files.length} changed`}>
                {detail.files.slice(0, 5).map((f) => (
                  <div key={f.path} className="flex items-center gap-2 text-xs">
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-2">{f.path}</span>
                    <DiffStat additions={f.additions} deletions={f.deletions} />
                  </div>
                ))}
              </Section>
            )}
            {latest && (
              <Section title="Latest">
                <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
                  <Avatar person={latest.author} size="sm" />
                  <span className="truncate">
                    <span className="text-fg">{latest.author?.login ?? "Someone"}</span>{" "}
                    {latest.kind === "commit" ? `pushed “${(latest.message ?? "").split("\n")[0]}”` : latest.kind === "review" ? "reviewed" : "commented"}
                  </span>
                  <span className="ml-auto shrink-0 text-fg-3">{timeAgo(latest.createdAt).replace(" ago", "")}</span>
                </div>
              </Section>
            )}
          </>
        ) : (
          <p className="mt-6 text-[13px] text-fg-3">Details couldn't load. Open it to try again.</p>
        )}
      </div>
      <div className="flex items-center gap-2 border-t border-line px-6 py-3">
        <Button variant="primary" onClick={() => navigate(item.ref)}>
          Open <ArrowUpRight size={13} />
        </Button>
        <Kbd>↵</Kbd>
      </div>
    </aside>
  );
}

function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="mt-6">
      <h3 className="mb-2 flex items-baseline gap-2 text-xs font-medium text-fg-3">
        {title}
        {note && <span className="font-normal text-fg-4">{note}</span>}
      </h3>
      <div className="grid gap-1.5">{children}</div>
    </section>
  );
}
