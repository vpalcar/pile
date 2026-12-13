import {
  fetchRequiredChecks,
  getBlockingReasons,
  judgeChecks,
  mergeWarnings,
  notRunReason,
  unreadReason,
  type BlockingReason,
  type GitHubInstance,
  type PullRequest,
  type RequiredChecks,
} from "@pile/github";

/** A branch of the stack being merged, with its PR (checks and reviews read). */
export interface StackPR {
  branch: string;
  pr: PullRequest;
}

export interface MergePlan {
  /** The first PR (bottom first) that can't be merged, and why: then none is merged. */
  blocked: { branch: string; pr: PullRequest; reasons: BlockingReason[] } | null;
  /** What doesn't block, but is worth saying before a merge, by PR. */
  warnings: string[];
}

/** What a PR read during a stack merge says to do: merge it, it's merged already (skip it), or stop. */
export const readStep = (pr: PullRequest | null): "open" | "merged" | "missing" => (pr?.merged ? "merged" : pr?.state === "open" ? "open" : "missing");

/**
 * Why a PR of a stack, about to be merged into the branch the stack lands on, can't be:
 * its checks by that branch's required ones. Read again after a merge below (`afterMerge`)
 * and not read in full, it would be judged by every check, wrong either way (an optional
 * failure blocks halfway, or a required one goes unseen): it stops, the rest left for a rerun.
 */
export function mergingNow(pr: PullRequest, required: RequiredChecks | null, afterMerge: boolean): BlockingReason[] {
  const reasons = getBlockingReasons(pr, judgeChecks(pr.checks, required, true));
  if (afterMerge && pr.checks.complete === false && required?.size !== 0) reasons.push({ type: "checks", message: unreadReason(pr.checks.denied) });
  return reasons;
}

/**
 * The checks the branch a stack lands on requires, which `pile merge` judges checks by,
 * as the review app does: only those block, as on GitHub. Null when they can't be read,
 * empty when none are required: either way every check counts (an unprotected trunk
 * doesn't make red CI mergeable).
 */
export async function mergeRules(github: GitHubInstance, branch: string): Promise<RequiredChecks | null> {
  // (None required stays an empty set, told apart from unknown: judgeChecks counts every
  // check for both, but unread checks matter only where some may be required.)
  return fetchRequiredChecks(github.client.api, github.client.repoOwner, github.client.repoName, branch).catch(() => null);
}

/**
 * Whether a stack can be merged, judged before any of it is: one PR that can't go would
 * otherwise leave the stack half merged. The same check rules as the review app's merge
 * button (see ReviewService.mergeInfo and prStack):
 *  - each PR's checks are judged by `required` (see judgeChecks): as on `landsOn` for the
 *    bottom and for PRs in a GitHub stack (GitHub judges those so where they sit);
 *  - merged PR by PR (not a GitHub stack), a PR above the bottom whose required checks
 *    never ran (CI only for PRs into the trunk, say) can't go: GitHub refuses it once it's
 *    moved onto the trunk, with the PRs below already merged;
 *  - in a merge of more than one PR, a PR whose checks couldn't all
 *    be read can't go (whether its required ones ran can't be told, and GitHub refusing
 *    it would stop the merge halfway; docs/models/merge_readiness.qnt, unreadTop);
 *  - GitHub's merge state of a PR above the bottom, based on the PR below (not in a GitHub
 *    stack), isn't judged: it's against a branch it won't merge into, and it's judged again
 *    once moved onto the trunk (see mergingNow).
 * Reviews are judged per PR as GitHub gives them: a PR above that the trunk's review rule
 * will want approved is found when it's moved there (not seen before, as before).
 */
export function planStackMerge(entries: StackPR[], options: { required: RequiredChecks | null; landsOn: string }): MergePlan {
  const { required, landsOn } = options;
  const warnings: string[] = [];
  let blocked: MergePlan["blocked"] = null;
  entries.forEach(({ branch, pr }, i) => {
    // (In a GitHub stack, GitHub judges every PR by the rules of the branch the stack lands
    // on, where it sits: a required check never run is "Expected" there too.)
    // (The bottom is moved onto `landsOn` before it's merged, wherever it's based now.)
    const checks = judgeChecks(pr.checks, required, i === 0 || pr.base.ref === landsOn || !!pr.stack);
    const offTrunk = i > 0 && !pr.stack && pr.base.ref !== landsOn;
    const reasons = getBlockingReasons(offTrunk ? { ...pr, mergeable: null, mergeable_state: "" } : pr, checks);
    const unreported = checks.required?.unreported;
    if (unreported?.length) reasons.push({ type: "checks", message: notRunReason(unreported) });
    // (Said as a blocker then: not again as a warning.)
    const warned = mergeWarnings({ checks: unreported?.length ? { ...checks, required: { ...checks.required!, unreported: undefined } } : checks });
    // (Rules unknown too: a required check may be among those not read. None required: no.)
    // (A GitHub stack is merged at once, by GitHub: it can't stop halfway.)
    if (entries.length > 1 && !pr.stack && pr.checks.complete === false && required?.size !== 0) reasons.push({ type: "checks", message: unreadReason(pr.checks.denied) });
    warnings.push(...warned.map((w) => `#${pr.number}: ${w}`));
    if (reasons.length > 0 && !blocked) blocked = { branch, pr, reasons };
  });
  return { blocked, warnings };
}
