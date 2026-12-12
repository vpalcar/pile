import type { Octokit } from "@octokit/rest";
import { rateLimited, type CheckOutcome } from "./required-checks.js";

/** A check run as REST gives it (GraphQL's are converted to this shape). */
export interface RawCheckRun {
  id: number;
  name: string;
  status: string | null;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  output?: { title?: string | null } | null;
  html_url?: string | null;
  details_url?: string | null;
  app?: { id?: number | null; slug?: string } | null;
}

/** A commit status (the latest for its context). */
export interface RawStatus {
  context: string;
  state: string;
  description?: string | null;
  target_url?: string | null;
}

/** A check run's outcome: skipped and neutral pass, as on GitHub; not finished is pending. */
export function checkRunOutcome(status: string | null, conclusion: string | null): CheckOutcome {
  if (status && status !== "completed") return "pending";
  switch (conclusion) {
    case "success":
      return "success";
    case "neutral":
    case "skipped":
      return "neutral";
    case null:
      return "pending";
    default:
      return "failure";
  }
}

/** A commit status's outcome ("expected": GitHub waits for it, as for a pending one). */
export const statusOutcome = (state: string): CheckOutcome =>
  state === "success" ? "success" : state === "pending" || state === "expected" ? "pending" : "failure";

/**
 * A commit's check runs and commit statuses, and whether that's all of them: a read (or a
 * page of one) that failed gives what it could, marked incomplete. Judging required checks
 * by name needs to tell "not reported" from "not read". Shared by `pile merge` and the
 * review app, so both judge the same checks.
 *
 * `denied`: GitHub refused the token (403, not a rate limit: no Checks or Commit
 * statuses access). That won't pass by trying again, so it isn't tried again here, and
 * callers say so rather than "try again".
 */
export async function readCommitChecks(
  api: Octokit,
  repo: { owner: string; repo: string },
  ref: string,
): Promise<{ runs: RawCheckRun[]; statuses: RawStatus[]; complete: boolean; denied: boolean }> {
  let failed = false;
  let denied = false;
  // (403 only: a 404 may be a commit GitHub hasn't indexed yet, worth trying again.)
  const refused = (error: unknown) => {
    const e = error as { status?: number; message?: string; response?: { headers?: Record<string, string | undefined> } };
    return e?.status === 403 && !rateLimited(e);
  };
  const failedRead = (error?: unknown) => {
    failed = true;
    if (refused(error)) denied = true;
    return [];
  };
  const [runs, statuses] = await Promise.all([
    // (Every page: a required check past the first hundred must still be seen. If any
    // page fails, the first hundred at least.)
    api
      .paginate(api.checks.listForRef, { ...repo, ref, per_page: 100 })
      // (Any failure, no access included (a token without Checks: read): what wasn't read
      // can't be judged, so it's incomplete.)
      // (Refused outright: asking for the first page alone would be refused too.)
      .catch((error) =>
        refused(error)
          ? failedRead(error)
          : (failed = true) &&
            api.checks
              .listForRef({ ...repo, ref, per_page: 100 })
              .then(({ data }) => data.check_runs)
              .catch((error) => failedRead(error)),
      ),
    api.repos
      .getCombinedStatusForRef({ ...repo, ref, per_page: 100 })
      .then(async ({ data }) => {
        if (!(data.total_count > data.statuses.length)) return data.statuses;
        // More contexts than one page: every status, newest first, the latest per context.
        const all = await api.paginate(api.repos.listCommitStatusesForRef, { ...repo, ref, per_page: 100 }).catch((error) => {
          if (refused(error)) denied = true;
          return null;
        });
        if (!all) {
          failed = true;
          return data.statuses;
        }
        const latest = new Map<string, (typeof all)[number]>();
        for (const status of all) if (!latest.has(status.context)) latest.set(status.context, status);
        return [...latest.values()] as unknown as typeof data.statuses;
      })
      .catch((error) => failedRead(error)),
  ]);
  return { runs: runs as RawCheckRun[], statuses: statuses as RawStatus[], complete: !failed, denied };
}
