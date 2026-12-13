import type { Octokit } from "@octokit/rest";
import { PileGitHubError, withGraphQL } from "./errors.js";

export type AutoMergeMethod = "merge" | "squash" | "rebase";

/** What to say where the repository doesn't allow auto-merge. */
export const AUTO_MERGE_OFF = "Merge when ready is off for this repository (Settings → General → Allow auto-merge)";

/** The PR's auto-merge as GitHub's mutation answered: no read can lag behind it. */
export interface AutoMergeRequest {
  method: AutoMergeMethod;
  enabledBy: string | null;
  enabledAt: string | null;
}

const REQUEST = "pullRequest { autoMergeRequest { enabledAt mergeMethod enabledBy { login } } }";
type Answer = { pullRequest: { autoMergeRequest: { enabledAt: string | null; mergeMethod: string; enabledBy: { login: string } | null } | null } | null };
const requestOf = (answer: Answer | null | undefined): AutoMergeRequest | null => {
  const r = answer?.pullRequest?.autoMergeRequest;
  return r ? { method: r.mergeMethod.toLowerCase() as AutoMergeMethod, enabledBy: r.enabledBy?.login ?? null, enabledAt: r.enabledAt } : null;
};

/** GraphQL reports its errors as a list; Octokit joins them into a message with boilerplate. */
function graphqlMessage(error: unknown): string {
  const errors = (error as { errors?: Array<{ message?: string }> }).errors;
  const listed = errors?.map((e) => e.message).filter(Boolean).join("; ");
  const message = listed || (error instanceof Error ? error.message : String(error));
  return message.replace(/ - https:\S*$/, "");
}

/** Says what GitHub's refusal means, in plain words. */
function autoMergeError(error: unknown): unknown {
  if (error instanceof PileGitHubError) return error;
  const message = graphqlMessage(error);
  if (/auto.?merge is not allowed/i.test(message)) {
    return new PileGitHubError("AUTO_MERGE_NOT_ALLOWED", AUTO_MERGE_OFF, undefined, { cause: error });
  }
  // GitHub refuses when nothing is left to wait for (clean, or only non-required checks failing).
  if (/(clean|unstable|has.?hooks) status/i.test(message)) {
    return new PileGitHubError("ALREADY_CLEAN", "It can be merged now", undefined, { cause: error });
  }
  // The same for a stack (seen live): every PR it would cover can be merged now.
  if (/not needed because all requested pull requests are already mergeable/i.test(message)) {
    return new PileGitHubError("ALREADY_CLEAN", "The stack can be merged now", undefined, { cause: error });
  }
  // Seen when the last required check had just passed: GitHub was merging it already.
  // (Turning off what's already off isn't refused: GitHub answers with it off.)
  if (/(can.?t|cannot|could not) disable auto.?merge/i.test(message)) {
    return new PileGitHubError("CANT_DISABLE", "GitHub wouldn't turn it off (it may be merging the PR right now)", undefined, { cause: error });
  }
  // Seen live when two changes to one stack's auto-merge come close together.
  if (/another stack operation is in progress/i.test(message)) {
    return new PileGitHubError("STACK_BUSY", "GitHub is still busy with another change to this stack: try again in a moment", undefined, { cause: error });
  }
  if ((error as { errors?: unknown }).errors) return new PileGitHubError("AUTO_MERGE_FAILED", message, undefined, { cause: error });
  return error;
}

/**
 * Turns on "merge when ready": GitHub merges the PR once its checks and reviews pass. Says how it stands.
 *
 * `stack`: the PR is in a native GitHub stack. GitHub refuses plain auto-merge there ("Auto-merge
 * is not supported for stacked pull requests"); with `includeStack` it turns it on for the PR and
 * every open PR below it, merged together once all are ready. A stack has one such request, held
 * by the topmost PR it covers: turned on higher up, it moves there; lower down, nothing changes.
 */
export async function enableAutoMerge(octokit: Octokit, prNodeId: string, method: AutoMergeMethod, { stack = false }: { stack?: boolean } = {}): Promise<AutoMergeRequest | null> {
  try {
    const data = await withGraphQL("Turning on auto-merge", () =>
      octokit.graphql<{ enablePullRequestAutoMerge?: Answer | null }>(
        `mutation($id: ID!, $mergeMethod: PullRequestMergeMethod!${stack ? ", $includeStack: Boolean" : ""}) {
          enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $mergeMethod${stack ? ", includeStack: $includeStack" : ""} }) { ${REQUEST} }
        }`,
        { id: prNodeId, mergeMethod: method.toUpperCase(), ...(stack && { includeStack: true }) },
      ),
    );
    return requestOf(data.enablePullRequestAutoMerge);
  } catch (error) {
    throw autoMergeError(error);
  }
}

/**
 * Turns auto-merge off again. Says how it stands (null: off).
 *
 * `stack`: the PR is in a native GitHub stack: turns off the stack's request covering it, held
 * by this PR or one above, for every PR it covers. (Without it, GitHub turns off only a request
 * this PR itself holds, and answers "off" either way: from a PR it covers, it stays on.)
 */
export async function disableAutoMerge(octokit: Octokit, prNodeId: string, { stack = false }: { stack?: boolean } = {}): Promise<AutoMergeRequest | null> {
  try {
    const data = await withGraphQL("Turning off auto-merge", () =>
      octokit.graphql<{ disablePullRequestAutoMerge?: Answer | null }>(
        `mutation($id: ID!${stack ? ", $includeStack: Boolean" : ""}) { disablePullRequestAutoMerge(input: { pullRequestId: $id${stack ? ", includeStack: $includeStack" : ""} }) { ${REQUEST} } }`,
        { id: prNodeId, ...(stack && { includeStack: true }) },
      ),
    );
    return requestOf(data.disablePullRequestAutoMerge);
  } catch (error) {
    throw autoMergeError(error);
  }
}
