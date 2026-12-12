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
export const rateLimited = (error: ApiError & { message?: string }) =>
  error.response?.headers?.["x-ratelimit-remaining"] === "0" || !!error.response?.headers?.["retry-after"] || /rate limit/i.test(error.message ?? "");

/**
 * The checks a branch requires, by name. `apps` says which app must report a check, where
 * every rule requiring it names the same one: a run of that name from another app doesn't
 * count for it (GitHub keeps waiting for the named app's).
 */
export type RequiredChecks = Set<string> & { apps?: Map<string, number> };

type Requirement = { name: string; app: number | null };

export async function fetchRequiredChecks(api: Octokit, owner: string, repo: string, branch: string): Promise<RequiredChecks | null> {
  const [protection, rules] = await Promise.all([
    api.repos
      .getBranch({ owner, repo, branch })
      .then(({ data }) => {
        // (Protected by rulesets only: classic protection off, nothing required by it.)
        if (!data.protected || data.protection?.enabled === false) return [] as Requirement[];
        // GitHub always describes the required checks ("off" when there are none);
        // protected but undescribed means this token can't see them: unknown.
        const checks = data.protection?.required_status_checks as
          | { enforcement_level?: string; contexts?: string[]; checks?: Array<{ context: string; app_id?: number | null }> }
          | undefined;
        if (!checks) return null;
        if (checks.enforcement_level === "off") return [] as Requirement[];
        // (`checks` names the app for each, where one must report it; -1 or none: any app.)
        const apps = new Map((checks.checks ?? []).map((c) => [c.context, c.app_id ?? null]));
        return (checks.contexts ?? []).map((name): Requirement => ({ name, app: anyApp(apps.get(name)) }));
      })
      .catch((error: ApiError) => (!rateLimited(error) && (error.status === 403 || error.status === 404) ? null : Promise.reject(error))),
    // (Every page: org rulesets can add many rules.)
    api
      .paginate("GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: 100 })
      .then((data) => {
        const rules = data as unknown as Array<{ type: string; parameters?: { required_status_checks?: Array<{ context: string; integration_id?: number | null }> } }>;
        // (Required workflows and code scanning make GitHub require checks whose names
        // these rules don't give: unknown, so every check counts rather than missing one.)
        if (rules.some((r) => r.type === "workflows" || r.type === "code_scanning")) return null;
        return rules
          .filter((r) => r.type === "required_status_checks")
          .flatMap((r) => r.parameters?.required_status_checks?.map((c): Requirement => ({ name: c.context, app: anyApp(c.integration_id) })) ?? []);
      })
      // Rulesets aren't available everywhere (older GitHub Enterprise): none, then.
      .catch((error: ApiError) => (error.status === 404 ? ([] as Requirement[]) : error.status === 403 && !rateLimited(error) ? null : Promise.reject(error))),
  ]);
  if (protection === null || rules === null) return null;
  const all = [...protection, ...rules];
  const required: RequiredChecks = new Set(all.map((r) => r.name));
  // (An app where the rules naming the check name one app: a rule taking any app is met
  // by that app's too. Two different apps: by name only.)
  const apps = new Map<string, number>();
  for (const name of required) {
    const named = new Set(all.filter((r) => r.name === name && r.app !== null).map((r) => r.app!));
    const [app] = named;
    if (named.size === 1) apps.set(name, app);
  }
  if (apps.size) required.apps = apps;
  return required;
}

const anyApp = (app: number | null | undefined) => (app === undefined || app === null || app === -1 ? null : app);

export type CheckOutcome = "success" | "neutral" | "failure" | "pending";

/** A check run or commit status, by its name (the context branch protection names). */
export interface NamedCheck {
  name: string;
  state: CheckOutcome;
  /** The app that reported it (check runs; unknown for commit statuses). */
  app?: number | null;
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
 * Whether a check is one the rules require: by name, and from the app they name, if any:
 * a run from another app isn't it. A commit status (its app isn't known) counts by name:
 * classic protection ties a check to the app that last reported it, and apps such as
 * Vercel or CircleCI report statuses; not counting them would wait for good. (A status of
 * that name posted by someone else is taken for the app's: looser than GitHub there.)
 */
export function isRequired(check: Pick<NamedCheck, "name" | "app">, required: RequiredChecks): boolean {
  if (!required.has(check.name)) return false;
  const app = required.apps?.get(check.name);
  return app === undefined || check.app === undefined || check.app === null || check.app === app;
}

/**
 * How a PR's checks stand against the required ones. Skipped and neutral count as passed,
 * as on GitHub. A name reported more than once (matrix legs sharing a name) counts by its
 * worst: failed if any failed, else running if any runs.
 */
export function requiredSummary(checks: NamedCheck[], required: RequiredChecks, onTrunk = true): RequiredSummary {
  const byName = new Map<string, CheckOutcome[]>();
  for (const check of checks) if (isRequired(check, required)) byName.set(check.name, [...(byName.get(check.name) ?? []), check.state]);
  const failing: string[] = [];
  const waiting: string[] = [];
  const unreported: string[] = [];
  for (const name of [...required].sort()) {
    const states = byName.get(name);
    if (!states && !onTrunk) unreported.push(name);
    else if (!states || (!states.includes("failure") && states.includes("pending"))) waiting.push(name);
    else if (states.includes("failure")) failing.push(name);
  }
  // (A name failing as required isn't counted again as optional, from another app.)
  const optionalFailing = new Set(checks.filter((c) => !isRequired(c, required) && c.state === "failure" && !failing.includes(c.name)).map((c) => c.name)).size;
  return { failing, waiting, ...(unreported.length && { unreported }), optionalFailing };
}

/**
 * The summary as GitHub judges the PR where it sits when that's like being on the trunk (a
 * PR in a GitHub stack): required checks not reported are waited for ("Expected").
 */
export function asOnTrunk({ unreported, ...summary }: RequiredSummary): RequiredSummary {
  return unreported?.length ? { ...summary, waiting: [...summary.waiting, ...unreported].sort() } : summary;
}

