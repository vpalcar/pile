import type { Octokit } from "@octokit/rest";

/**
 * Which checks a branch requires before merging, as GitHub decides it: branch protection's
 * required status checks plus those from rulesets. pile merges a stack onto the trunk,
 * so the trunk's rules are what count, even for a PR based on another PR (whose base
 * is usually unprotected, so GitHub itself would call it mergeable).
 *
 * Collaborators with push access can read both. When they can't be read (no access, an
 * older GitHub Enterprise), the answer is `null`: unknown, and every check counts. A
 * failure that may pass (rate limit, outage) is thrown, so it isn't taken as the answer.
 */
type ApiError = { status?: number; response?: { headers?: Record<string, string | undefined> } };
/** A 403 that's a rate limit (GitHub sends those as 403 too): it will pass, so not "no access". */
const rateLimited = (error: ApiError & { message?: string }) =>
  error.response?.headers?.["x-ratelimit-remaining"] === "0" || !!error.response?.headers?.["retry-after"] || /rate limit/i.test(error.message ?? "");

export async function fetchRequiredChecks(api: Octokit, owner: string, repo: string, branch: string): Promise<Set<string> | null> {
  const [protection, rules] = await Promise.all([
    api.repos
      .getBranch({ owner, repo, branch })
      .then(({ data }) => {
        // (Protected by rulesets only: classic protection off, nothing required by it.)
        if (!data.protected || data.protection?.enabled === false) return [] as string[];
        // GitHub always describes the required checks ("off" when there are none);
        // protected but undescribed means this token can't see them: unknown.
        const checks = data.protection?.required_status_checks;
        if (!checks) return null;
        return checks.enforcement_level === "off" ? [] : (checks.contexts ?? []);
      })
      .catch((error: ApiError) => (!rateLimited(error) && (error.status === 403 || error.status === 404) ? null : Promise.reject(error))),
    // (Every page: org rulesets can add many rules.)
    api
      .paginate("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: 100 })
      .then((data) => {
        const rules = data as unknown as Array<{ type: string; parameters?: { required_status_checks?: Array<{ context: string }> } }>;
        // (Required workflows and code scanning make GitHub require checks whose names
        // these rules don't give: unknown, so every check counts rather than missing one.)
        if (rules.some((r) => r.type === "workflows" || r.type === "code_scanning")) return null;
        return rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks?.map((c) => c.context) ?? []);
      })
      // Rulesets aren't available everywhere (older GitHub Enterprise): none, then.
      .catch((error: ApiError) => (error.status === 404 ? [] : error.status === 403 && !rateLimited(error) ? null : Promise.reject(error))),
  ]);
  if (protection === null || rules === null) return null;
  return new Set([...protection, ...rules]);
}

export type CheckOutcome = "success" | "neutral" | "failure" | "pending";

/** A check run or commit status, by its name (the context branch protection names). */
export interface NamedCheck {
  name: string;
  state: CheckOutcome;
}

/** The required checks among a PR's checks that stand between it and a merge. */
export interface RequiredSummary {
  /** Required checks that failed. */
  failing: string[];
  /** Required checks running, or not reported at all (GitHub waits for them: "Expected"). */
  waiting: string[];
  /**
   * Required checks not reported, on a PR not based on the trunk: CI often runs only for
   * PRs into the trunk, so they come once the PR lands there. A warning, not a blocker.
   */
  unreported?: string[];
  /** Checks failing that aren't required (by name: a name reported twice counts once). */
  optionalFailing?: number;
}

/**
 * How a PR's checks stand against the required ones. Skipped and neutral count as passed,
 * as on GitHub. A name reported more than once (matrix legs sharing a name) counts by its
 * worst: failed if any failed, else running if any runs.
 */
export function requiredSummary(checks: NamedCheck[], required: Set<string>, onTrunk = true): RequiredSummary {
  const byName = new Map<string, CheckOutcome[]>();
  for (const check of checks) if (required.has(check.name)) byName.set(check.name, [...(byName.get(check.name) ?? []), check.state]);
  const failing: string[] = [];
  const waiting: string[] = [];
  const unreported: string[] = [];
  for (const name of [...required].sort()) {
    const states = byName.get(name);
    if (!states && !onTrunk) unreported.push(name);
    else if (!states || (!states.includes("failure") && states.includes("pending"))) waiting.push(name);
    else if (states.includes("failure")) failing.push(name);
  }
  const optionalFailing = new Set(checks.filter((c) => !required.has(c.name) && c.state === "failure").map((c) => c.name)).size;
  return { failing, waiting, ...(unreported.length && { unreported }), optionalFailing };
}
