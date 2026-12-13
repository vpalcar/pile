import { createHash } from "node:crypto";
import { Octokit } from "@octokit/rest";
import type { GitHubInstance } from "@pile/github";

/**
 * An in-memory GitHub with the read endpoints the review server uses. It answers
 * with ETags and honours If-None-Match with 304s, like GitHub, so tests can count
 * how many requests a scenario costs against the rate limit.
 */
export interface FakePR {
  number: number;
  head: string;
  base: string;
  sha: string;
  updatedAt: string;
  author: string;
  requested: string[];
  /** Team slugs whose review is requested. */
  teams?: string[];
  /** GitHub's review decision under the base branch's rules (null: none required). */
  decision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  /** Branch protection still wants an approving review (no conflicts, though). */
  reviewRequired?: boolean;
  draft?: boolean;
  /** GitHub's merge state when it isn't the one derived from reviews and required checks. */
  mergeState?: "BLOCKED" | "BEHIND" | "CLEAN" | "UNSTABLE" | "HAS_HOOKS" | "DIRTY" | "DRAFT" | "UNKNOWN";
  /** GitHub won't take auto-merge from the viewer (no permission, say), whatever the state. */
  autoMergeDenied?: boolean;
  /** Merged (on github.com, say): GraphQL says MERGED for it. */
  merged?: boolean;
  /** Set once someone turns on auto-merge (merge when ready). */
  autoMerge?: { method: "MERGE" | "SQUASH" | "REBASE"; by: string; at: string } | null;
  checks: Array<{ name: string; status: "completed" | "in_progress"; conclusion: string | null; /** The reporting app's id. */ app?: number }>;
}

export function fakeGitHub(options: {
  prs: number;
  viewer?: string;
  trunk?: string;
  graphql?: boolean;
  searchBroken?: boolean;
  teams?: string[];
  nativeStacks?: number[][];
  /** The trunk's required checks (branch protection); null: hidden from this token. Default: unprotected. */
  required?: string[] | null;
  /** The app that must report a required check, by name (branch protection's `checks[].app_id`). */
  requiredApps?: Record<string, number>;
  /** The repository's "Allow auto-merge" setting (default: allowed). */
  allowAutoMerge?: boolean;
  /** GraphQL down (a 502) rather than blocked (a 403). */
  graphqlOutage?: boolean;
}) {
  const graphqlEnabled = options.graphql ?? true;
  const viewer = options.viewer ?? "me";
  const trunk = options.trunk ?? "main";
  /** The repository's "Allow auto-merge" setting. */
  let allowAutoMerge = options.allowAutoMerge ?? true;
  const setAllowAutoMerge = (allowed: boolean) => {
    allowAutoMerge = allowed;
  };
  const live: FakePR[] = Array.from({ length: options.prs }, (_, i) => {
    const number = i + 1;
    // Every fifth PR starts a stack of three.
    const stacked = i % 5 === 1 || i % 5 === 2;
    return {
      number,
      head: `feature/${number}`,
      base: stacked ? `feature/${number - 1}` : trunk,
      sha: `sha${number}`.padEnd(40, "0"),
      updatedAt: new Date(Date.UTC(2026, 10, 1, 0, number)).toISOString(),
      author: i % 3 === 0 ? viewer : `dev${i % 4}`,
      requested: i % 4 === 0 ? [viewer] : [],
      checks: [
        { name: "build", status: "completed", conclusion: "success" },
        { name: "test", status: i % 7 === 0 ? "in_progress" : "completed", conclusion: i % 7 === 0 ? null : "success" },
      ],
    };
  });

  const prs = live;
  const user = (login: string) => ({ login, avatar_url: `https://avatars/${login}` });
  const pr = (p: FakePR, full = false) => ({
    number: p.number,
    node_id: `PR_${p.number}`,
    auto_merge: p.autoMerge ? { enabled_by: user(p.autoMerge.by), merge_method: p.autoMerge.method.toLowerCase(), commit_title: null, commit_message: null } : null,
    title: `PR ${p.number}`,
    state: "open",
    draft: !!p.draft,
    merged_at: null,
    user: user(p.author),
    head: { ref: p.head, sha: p.sha },
    base: { ref: p.base, sha: "base".padEnd(40, "0"), repo: { default_branch: trunk } },
    requested_reviewers: p.requested.map(user),
    requested_teams: (p.teams ?? []).map((slug) => ({ slug, name: slug })),
    labels: [],
    assignees: [],
    updated_at: p.updatedAt,
    created_at: p.updatedAt,
    html_url: `https://github.com/o/r/pull/${p.number}`,
    ...(full ? { additions: 10, deletions: 2, comments: 0, review_comments: 0, body_html: "", mergeable: mergeState(p) !== "DIRTY", mergeable_state: mergeState(p).toLowerCase(), stack: stackOf(p.number) } : {}),
  });

  /** GitHub's search index trails writes: while set, searches answer from this snapshot. */
  let searchIndex: FakePR[] | null = null;
  /** Reads by number (and GitHub's stack listing) trail too, a replica a second behind, while set. */
  let readsLag = false;
  const stackView = () => (readsLag && searchIndex ? searchIndex : live);
  const stacks = () =>
    (options.nativeStacks ?? []).map((numbers, i) => ({
      number: 100 + i,
      open: true,
      base: { ref: trunk },
      pull_requests: numbers.map((n) => ({ number: n, title: `PR ${n}`, state: "open", draft: !!stackView()[n - 1].draft, merged_at: null, head: { ref: prs[n - 1].head } })),
    }));
  /** The native stack a PR is in, as REST's PR read gives it. */
  const stackOf = (number: number) => {
    const i = (options.nativeStacks ?? []).findIndex((numbers) => numbers.includes(number));
    if (i < 0) return null;
    const numbers = options.nativeStacks![i];
    return { number: 100 + i, position: numbers.indexOf(number) + 1, size: numbers.length, base: { ref: trunk } };
  };
  const failures = new Map<string, { status: number; times: number }>();
  const failOnce = (path: string, status: number, times = 1) => failures.set(path, { status, times });
  const routes: Array<[RegExp, (m: RegExpMatchArray, url: URL) => unknown]> = [
    [/^\/user$/, () => user(viewer)],
    // The trunk's protection, as a collaborator sees it.
    [/^\/repos\/o\/r\/branches\/([^/]+)$/, () =>
      options.required === undefined
        ? { protected: false }
        : options.required === null
          ? { protected: true }
          : { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "non_admins", contexts: options.required, checks: options.required.map((context) => ({ context, app_id: options.requiredApps?.[context] ?? null })) } } }],
    [/^\/repos\/o\/r\/rules\/branches\/([^/]+)$/, () => []],
    [/^\/repos\/o\/r$/, () => ({ allow_auto_merge: allowAutoMerge, default_branch: trunk })],
    // A file at a commit that isn't local (JSON: with its blob sha).
    // (As the "object" media type answers for a directory, and for a symlink to a file.)
    [/^\/repos\/o\/r\/contents\/remote-dir$/, () => ({ type: "dir", path: "remote-dir", sha: "d".repeat(40), entries: [{ type: "file", path: "remote-dir/a.py" }] })],
    [/^\/repos\/o\/r\/contents\/remote-link$/, () => ({ type: "file", encoding: "base64", content: Buffer.from("x\n").toString("base64"), sha: "e".repeat(40), path: "remote.py" })],
    [/^\/repos\/o\/r\/contents\/remote\.py$/, () => ({ type: "file", encoding: "base64", content: Buffer.from("def f():\n    return 1\n").toString("base64"), sha: "b".repeat(40), path: "remote.py" })],
    [/^\/user\/teams$/, () => (options.teams ?? []).map((slug) => ({ slug, name: slug, organization: { login: "o" } }))],
    [/^\/repos\/o\/r\/pulls$/, (_m, url) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("per_page") ?? 30);
      return prs.slice((page - 1) * size, page * size).map((p) => pr(p));
    }],
    [/^\/repos\/o\/r\/pulls\/(\d+)$/, (m) => pr(prs[Number(m[1]) - 1], true)],
    [/^\/repos\/o\/r\/pulls\/(\d+)\/(reviews|files|comments|commits)$/, () => []],
    [/^\/repos\/o\/r\/issues\/(\d+)\/comments$/, () => []],
    [/^\/repos\/o\/r\/commits\/([^/]+)\/check-runs$/, (m) => {
      const p = prs.find((x) => x.sha === m[1]);
      return { total_count: p?.checks.length ?? 0, check_runs: (p?.checks ?? []).map((c, i) => ({ id: i + 1, name: c.name, status: c.status, conclusion: c.conclusion, started_at: null, completed_at: null, output: { title: null }, html_url: null, details_url: null, app: { slug: "github-actions", ...(c.app && { id: c.app }) } })) };
    }],
    [/^\/repos\/o\/r\/commits\/([^/]+)\/status$/, () => ({ state: "success", statuses: [] })],
    // Native GitHub stacks (numbered 100, 101, …), bottom first.
    [/^\/repos\/o\/r\/stacks$/, (_m, url) => stacks().filter((s) => !url.searchParams.has("pull_request") || s.pull_requests.some((p) => p.number === Number(url.searchParams.get("pull_request"))))],
    [/^\/repos\/o\/r\/stacks\/(\d+)$/, (m) => stacks().find((s) => s.number === Number(m[1]))],
  ];

  // GraphQL: the two queries the review server sends, answered from the same repo.
  let points = 5000;
  const gqlUser = (login: string) => ({ login, avatarUrl: `https://avatars/${login}` });
  const counts = (p: FakePR) => {
    const by = new Map<string, number>();
    for (const c of p.checks) {
      const state = c.status === "completed" ? (c.conclusion ?? "success").toUpperCase() : "IN_PROGRESS";
      by.set(state, (by.get(state) ?? 0) + 1);
    }
    return [...by].map(([state, count]) => ({ state, count }));
  };
  const node = (p: FakePR) => ({
    number: p.number,
    title: `PR ${p.number}`,
    url: `https://github.com/o/r/pull/${p.number}`,
    isDraft: !!p.draft,
    state: p.merged ? "MERGED" : "OPEN",
    mergedAt: p.merged ? p.updatedAt : null,
    createdAt: p.updatedAt,
    updatedAt: p.updatedAt,
    additions: 10,
    deletions: 2,
    totalCommentsCount: 0,
    reviewDecision: p.reviewRequired ? "REVIEW_REQUIRED" : (p.decision ?? null),
    mergeStateStatus: mergeState(p),
    headRefName: p.head,
    headRefOid: p.sha,
    baseRefName: p.base,
    baseRefOid: "base".padEnd(40, "0"),
    autoMergeRequest: p.autoMerge ? { enabledAt: p.autoMerge.at } : null,
    author: gqlUser(p.author),
    reviewRequests: { nodes: p.requested.map((l) => ({ requestedReviewer: { __typename: "User", ...gqlUser(l) } })) },
    latestReviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { checkRunCountsByState: counts(p), statusContextCountsByState: [] } } } }] },
  });

  /**
   * GitHub's mergeStateStatus: blocked while an approval is wanted or a required check (of a PR into
   * the trunk or in a GitHub stack, the only ones it applies to) is missing, running or failing; unstable when only an optional check fails; otherwise clean
   * (what a test sets wins).
   */
  const mergeState = (p: FakePR): NonNullable<FakePR["mergeState"]> =>
    p.mergeState ??
    (p.draft
      ? "DRAFT"
      : p.reviewRequired || ((p.base === trunk || stackOf(p.number)) && (options.required ?? []).some((name) => !p.checks.some((c) => c.name.startsWith(name) && c.status === "completed" && c.conclusion === "success")))
      ? "BLOCKED"
      : p.checks.some((c) => c.conclusion === "failure")
        ? "UNSTABLE"
        : "CLEAN");
  /** GitHub refuses auto-merge for these: nothing is left to wait for. */
  const mergeableNow = (p: FakePR) => ["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(mergeState(p));
  /** A PR's native stack, bottom first (as recorded live: tmp/live/amstack). */
  const lineOf = (p: FakePR) => (options.nativeStacks ?? []).find((numbers) => numbers.includes(p.number))?.map((n) => live[n - 1]) ?? null;
  /** The PRs a stack auto-merge from `p` would cover: it and every one below it. */
  const coveredBy = (p: FakePR) => {
    const line = lineOf(p);
    return line ? line.slice(0, line.indexOf(p) + 1) : [p];
  };

  const graphql = (query: string, variables: Record<string, unknown>) => {
    points--;
    if (query.includes("enablePullRequestAutoMerge") || query.includes("disablePullRequestAutoMerge")) {
      const p = live.find((x) => `PR_${x.number}` === variables.id);
      const fail = (message: string) => ({ data: null, errors: [{ type: "UNPROCESSABLE", message }] });
      if (!p) return fail("Could not resolve to a node with the global id");
      // In a native stack, GitHub keeps one request per stack, on the topmost PR it covers:
      // it covers that PR and every one below it. (As answered live: see tmp/live/amstack.)
      const line = lineOf(p);
      const includeStack = variables.includeStack === true;
      const at = line?.indexOf(p) ?? -1;
      // The PR holding the request covering this one: it, or one above.
      const holder = line?.slice(at).find((x) => x.autoMerge);
      if (query.includes("disablePullRequestAutoMerge")) {
        // (Without includeStack, only a request this PR holds; from a covered PR, nothing,
        // answered as off all the same.)
        if (line && includeStack) {
          if (holder) holder.autoMerge = null;
        } else p.autoMerge = null;
      } else {
        if (!allowAutoMerge) return fail("Pull request Auto merge is not allowed for this repository");
        if (line && !includeStack) return fail("Auto-merge is not supported for stacked pull requests.");
        if (p.draft) return fail("Pull request Pull request is a draft");
        if (p.autoMergeDenied) return fail("Viewer does not have permission to enable auto-merge");
        if (line && coveredBy(p).every(mergeableNow)) return fail("Auto-merge is not needed because all requested pull requests are already mergeable");
        if (!line && mergeableNow(p)) return fail(`Pull request is in ${mergeState(p).toLowerCase()} status`);
        // (Already covered from above: left as it is.)
        if (!line || !holder || holder === p) {
          for (const x of coveredBy(p)) x.autoMerge = null;
          p.autoMerge = { method: String(variables.mergeMethod) as "MERGE", by: viewer, at: new Date().toISOString() };
        }
      }
      // (Not an update of the PR: GitHub leaves its updatedAt alone.)
      return { data: { rateLimit: { cost: 1, remaining: points, limit: 5000, resetAt: "2033-05-18T03:33:20Z" }, [query.includes("disable") ? "disablePullRequestAutoMerge" : "enablePullRequestAutoMerge"]: { pullRequest: { autoMergeRequest: p.autoMerge ? { enabledAt: p.autoMerge.at, mergeMethod: p.autoMerge.method, enabledBy: { login: p.autoMerge.by } } : null } } } };
    }
    const prs = searchIndex && (readsLag || query.includes("query PileInbox") || query.includes("query PileSearch")) ? searchIndex : live;
    const rateLimit = { cost: 1, remaining: points, limit: 5000, resetAt: "2033-05-18T03:33:20Z" };
    if (query.includes("query PileInbox")) {
      // Two searches (yours, and review requests); the full pass adds sizes and checks.
      const full = query.includes("additions");
      const pick = (p: FakePR) => {
        const n = node(p) as Record<string, unknown>;
        if (!full) {
          delete n.additions;
          delete n.deletions;
          delete n.commits;
        }
        return n;
      };
      return {
        data: {
          viewer: gqlUser(viewer),
          rateLimit,
          repository: { defaultBranchRef: { name: trunk }, pullRequests: { totalCount: prs.length } },
          // A token that can't search this repo gets empty results, not an error.
          mine: { nodes: options.searchBroken ? [] : prs.filter((p) => p.author === viewer).map(pick) },
          review: {
            nodes: options.searchBroken
              ? []
              : prs.filter((p) => (p.requested.includes(viewer) || (p.teams ?? []).some((t) => options.teams?.includes(t))) && p.author !== viewer).map(pick),
          },
        },
      };
    }
    if (query.includes("query PileStackPRs")) {
      const repository: Record<string, unknown> = { defaultBranchRef: { name: trunk } };
      for (const [, alias, n] of query.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)) repository[alias] = prs[Number(n) - 1] ? node(prs[Number(n) - 1]) : null;
      return { data: { rateLimit, repository } };
    }
    if (query.includes("query PileStack(")) {
      // Aliases c0.. ask for PRs based on a branch, p0.. for the PR with that head.
      const repository: Record<string, unknown> = { defaultBranchRef: { name: trunk } };
      for (const [key, branch] of Object.entries(variables)) {
        if (/^c\d+$/.test(key)) repository[key] = { nodes: prs.filter((p) => p.base === branch).map(node) };
        if (/^p\d+$/.test(key)) repository[key] = { nodes: prs.filter((p) => p.head === branch).map(node) };
      }
      return { data: { rateLimit, repository } };
    }
    if (query.includes("query PileSearch")) {
      return { data: { rateLimit, search: { nodes: prs.filter((p) => String(variables.q).includes(String(p.number))).map(node) } } };
    }
    const p = prs[Number(variables.number) - 1];
    if (!p) return { data: { rateLimit, repository: { defaultBranchRef: { name: trunk }, pullRequest: null } } };
    return {
      data: {
        rateLimit,
        repository: {
          defaultBranchRef: { name: trunk },
          autoMergeAllowed: allowAutoMerge,
          pullRequest: {
            ...node(p),
            id: `PR_${p.number}`,
            autoMergeRequest: p.autoMerge ? { enabledAt: p.autoMerge.at, mergeMethod: p.autoMerge.method, enabledBy: { login: p.autoMerge.by } } : null,
            state: "OPEN",
            merged: false,
            mergedAt: null,
            bodyHTML: "",
            mergeable: mergeState(p) === "DIRTY" ? "CONFLICTING" : "MERGEABLE",
            // As GitHub answers it: false while it's on, as well as where it would refuse.
            viewerCanEnableAutoMerge: allowAutoMerge && !p.draft && !p.autoMerge && !p.autoMergeDenied && !coveredBy(p).every(mergeableNow),
            reviewDecision: p.reviewRequired ? "REVIEW_REQUIRED" : (p.decision ?? null),
            labels: { nodes: [] },
            assignees: { nodes: [] },
            reviews: { nodes: [] },
            comments: { nodes: [] },
            commits: { nodes: [] },
            reviewThreads: { nodes: [] },
            lastCommit: {
              nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: p.checks.map((c, i) => ({ __typename: "CheckRun", databaseId: i + 1, name: c.name, status: c.status.toUpperCase(), conclusion: c.conclusion?.toUpperCase() ?? null, startedAt: null, completedAt: null, detailsUrl: null, url: null, title: null, checkSuite: { app: { slug: "github-actions", ...(c.app && { databaseId: c.app }) } } })) } } } }],
            },
          },
        },
      },
    };
  };

  let remaining = 5000;
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/graphql" && !failures.has("/graphql")) {
      if (!graphqlEnabled) return new Response(JSON.stringify({ message: options.graphqlOutage ? "Bad gateway" : "GraphQL is blocked here" }), { status: options.graphqlOutage ? 502 : 403, headers: { "content-type": "application/json" } });
      const { query, variables } = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(graphql(query, variables)), { status: 200, headers: { "content-type": "application/json" } });
    }
    const route = routes.find(([re]) => re.test(url.pathname));
    // failOnce(path, status, times): the next requests for that path fail (an outage, say).
    const failing = failures.get(url.pathname);
    if (failing) {
      if (--failing.times <= 0) failures.delete(url.pathname);
      // (A 429 is the quota used up, as GitHub says it.)
      const quota = failing.status === 429 ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "2000000000" } : {};
      return new Response(JSON.stringify({ message: failing.status === 429 ? "API rate limit exceeded" : "Server error" }), { status: failing.status, headers: { "content-type": "application/json", ...quota } });
    }
    if (!route) return new Response(JSON.stringify({ message: `Not faked: ${url.pathname}` }), { status: 404 });
    const body = JSON.stringify(route[1](url.pathname.match(route[0])!, url));
    const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
    const headers = new Headers(init?.headers);
    const notModified = headers.get("if-none-match") === etag;
    if (!notModified) remaining--;
    const rate = { "x-ratelimit-remaining": String(remaining), "x-ratelimit-limit": "5000", "x-ratelimit-reset": "2000000000", "x-ratelimit-resource": "core" };
    if (notModified) return new Response(null, { status: 304, headers: { etag, ...rate } });
    return new Response(body, { status: 200, headers: { "content-type": "application/json", etag, ...rate } });
  };

  /**
   * Time passing in a busy repo: running checks report progress (their responses
   * change) and one PR gets a new push.
   */
  let ticks = 0;
  const tick = () => {
    ticks++;
    for (const p of prs) for (const c of p.checks) if (c.status === "in_progress") c.name = c.name.replace(/ \(\d+\)$/, "") + ` (${ticks})`;
    const pushed = prs[ticks % prs.length];
    pushed.sha = `sha${pushed.number}t${ticks}`.padEnd(40, "0");
    pushed.updatedAt = new Date(Date.parse(pushed.updatedAt) + 60_000).toISOString();
  };

  /** A fresh client on the same repo, like a new `pile review` process. */
  const client = () => {
    const octokit = new Octokit({ request: { fetch } });
    const prOps = { convertToDraft: (n: number) => setDraft(n, true), markReadyForReview: (n: number) => setDraft(n, false) };
    return { client: { api: octokit, repoOwner: "o", repoName: "r" }, prs: prOps } as unknown as GitHubInstance;
  };
  /** Marking ready / converting to draft, as the GraphQL mutations do: bumps updatedAt. */
  const setDraft = async (number: number, draft: boolean) => {
    const p = live[number - 1];
    p.draft = draft;
    // A draft can't merge by itself: GitHub turns auto-merge off.
    if (draft) p.autoMerge = null;
    p.updatedAt = new Date(Date.parse(p.updatedAt) + 60_000).toISOString();
    return { draft, updatedAt: p.updatedAt };
  };
  const github = client();
  /** Search stops seeing changes (a lagging index) until `catchUp`. */
  const freezeSearch = (options: { reads?: boolean } = {}) => {
    readsLag = !!options.reads;
    searchIndex = live.map((p) => ({ ...p, checks: p.checks.map((c) => ({ ...c })) }));
  };
  const catchUp = () => {
    searchIndex = null;
    readsLag = false;
  };
  /** The outage is over: every path answers again. */
  const recover = () => failures.clear();
  return { github, client, prs, tick, setDraft, setAllowAutoMerge, freezeSearch, catchUp, failOnce, recover };
}
