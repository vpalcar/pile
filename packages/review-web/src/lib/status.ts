import type { ChecksSummary, Detail, InboxItem, PRState, StackEntry } from "../api";

export type Tone = "green" | "red" | "amber" | "blue" | "purple" | "gray";

export interface Readiness {
  /** Short label shown in badges. */
  label: string;
  /** One sentence for tooltips. */
  detail: string;
  tone: Tone;
  /** Sort weight: lower needs attention sooner. */
  rank: number;
}

interface Signals {
  state: PRState | "local";
  decision: InboxItem["reviewDecision"];
  checks: ChecksSummary | null;
  unpushed?: boolean;
}

/**
 * One answer to "where is this PR?", in priority order: finished states first, then
 * things that block merging, then review progress.
 */
export function readiness({ state, decision, checks, unpushed }: Signals): Readiness {
  if (state === "merged") return { label: "Merged", detail: "Merged into the base branch.", tone: "purple", rank: 8 };
  if (state === "closed") return { label: "Closed", detail: "Closed without merging.", tone: "gray", rank: 9 };
  if (state === "local") {
    return { label: "Local", detail: "Only on this machine. Run `pile submit` to open a pull request.", tone: "amber", rank: 6 };
  }
  if (state === "draft") return { label: "Draft", detail: "Not ready for review yet.", tone: "gray", rank: 5 };
  const blocking = blockingChecks(checks);
  if (blocking === "failure") {
    const failing = checks?.required?.failing;
    return {
      label: "Checks failing",
      detail: failing ? `Required ${failing.length === 1 ? "check" : "checks"} failing: ${failing.join(", ")}.` : `${checks!.failed} of ${checks!.total} checks failed.`,
      tone: "red",
      rank: 1,
    };
  }
  if (decision === "changes_requested") return { label: "Changes requested", detail: "A reviewer asked for changes.", tone: "red", rank: 1 };
  if (decision === "approved") {
    // (Checks not all read, the rules requiring some: whether it can merge isn't known.)
    if (checks?.unread) return { label: "Approved", detail: "Approved; its checks couldn't all be read, so whether the required ones passed isn't known.", tone: "green", rank: 3 };
    // (Off the trunk with required checks that only run there: not mergeable on its own,
    // and the stack merge waits for them; the PR below goes first.)
    if (checks?.required?.unreported?.length && blocking !== "pending")
      return { label: "Approved", detail: "Approved; required checks run once it's on the trunk (the PR below merges first).", tone: "green", rank: 3 };
    if (blocking === "pending") return { label: "Approved", detail: checks?.required ? "Approved; waiting for required checks." : "Approved; checks are still running.", tone: "green", rank: 3 };
    if (unpushed) return { label: "Approved", detail: "Approved, but local commits aren't pushed yet.", tone: "green", rank: 3 };
    const optional = optionalFailing(checks);
    return {
      label: "Ready to merge",
      detail:
        !checks || checks.state === "none"
          ? "Approved. No checks are configured."
          : optional
            ? `Approved and required checks pass; ${optional} optional ${optional === 1 ? "check" : "checks"} failing.`
            : checks.state === "pending"
              ? "Approved and required checks pass; others are still running."
              : "Approved and checks pass.",
      tone: "green",
      rank: 2,
    };
  }
  if (decision === "review_required") return { label: "In review", detail: "Waiting for requested reviewers.", tone: "blue", rank: 4 };
  if (decision === "commented") return { label: "In review", detail: "Reviewers have commented; no approval yet.", tone: "blue", rank: 4 };
  return { label: "Open", detail: "No reviewers requested yet.", tone: "gray", rank: 5 };
}

/**
 * How the checks stand for merging: by the required ones when they're known (GitHub
 * merges once those pass, whatever optional ones say), else by all of them.
 */
export function blockingChecks(checks: ChecksSummary | null | undefined): ChecksSummary["state"] | undefined {
  const required = checks?.required;
  if (!required) return checks?.state;
  return required.failing.length ? "failure" : required.waiting.length ? "pending" : checks!.state === "none" ? "none" : "success";
}

/** Failing checks that don't block a merge (known only when the required ones are). */
export const optionalFailing = (checks: ChecksSummary | null | undefined) =>
  checks?.required ? (checks.required.optionalFailing ?? Math.max(0, checks.failed - checks.required.failing.length)) : 0;

export const itemReadiness = (item: InboxItem): Readiness =>
  readiness({ state: item.state, decision: item.reviewDecision, checks: item.checks, unpushed: item.local?.unpushed });

export const detailReadiness = (detail: Detail): Readiness =>
  readiness({ state: detail.state, decision: detail.reviewDecision, checks: detail.checksSummary, unpushed: !!detail.local && detail.local.ahead > 0 });

/**
 * Stack entries carry their own checks and review state (fetched with the PR page);
 * the inbox only fills in for entries without them, such as local branches. The state
 * (draft, open, merged) is always the entry's: the page keeps its own stack current
 * (see share.ts and the server's writes.ts), while the inbox is polled on its own.
 */
export function entryReadiness(entry: StackEntry, items: InboxItem[]): Readiness {
  const item = items.find((i) =>
    entry.ref.kind === "pr" ? i.ref.kind === "pr" && i.ref.number === entry.ref.number : i.ref.kind === "branch" && i.ref.name === entry.ref.name,
  );
  if (entry.checks !== undefined || !item) {
    return readiness({ state: entry.state, decision: entry.reviewDecision, checks: entry.checks ?? null, unpushed: item?.local?.unpushed });
  }
  return itemReadiness({ ...item, state: entry.state, reviewDecision: entry.reviewDecision ?? item.reviewDecision });
}
