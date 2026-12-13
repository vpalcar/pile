import { describe, expect, it } from "vitest";
import { Octokit } from "@octokit/rest";
import { createGitHubClient, parseGitRemote } from "../src/client.js";
import { PROperations } from "../src/pr.js";
import { PileGitHubError, isGraphQLUnavailable, parsePRNumber } from "../src/errors.js";
import { blockingReasons, judgeChecks, mergeWarnings } from "../src/merge-rules.js";
import { fetchRequiredChecks, requiredSummary } from "../src/required-checks.js";
import { syncStack } from "../src/stacks.js";
import { readCommitChecks } from "../src/checks.js";
import { disableAutoMerge, enableAutoMerge } from "../src/auto-merge.js";
import { OfflineQueueProcessor } from "../src/queue.js";

type Handler = (url: URL, init: RequestInit) => { status?: number; body: unknown } | undefined;

/** PROperations backed by a fake fetch. Records every request as "METHOD /path". */
function fakeGitHub(handler: Handler) {
  const requests: string[] = [];
  const octokit = new Octokit({
    auth: "token",
    request: {
      fetch: async (input: string | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        requests.push(`${init.method ?? "GET"} ${url.pathname}`);
        const response = handler(url, init) ?? { status: 404, body: { message: "Not Found" } };
        return new Response(JSON.stringify(response.body), {
          status: response.status ?? 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  });
  const client = createGitHubClient({ token: "token", owner: "o", repo: "r", octokit });
  return { prs: new PROperations(client), requests };
}

const rawPR = (number: number, ref = `branch-${number}`) => ({
  number,
  node_id: `PR_${number}`,
  title: `PR ${number}`,
  body: null,
  state: "open",
  draft: false,
  head: { ref, sha: `sha${number}` },
  base: { ref: "main", sha: "base" },
  html_url: `https://github.com/o/r/pull/${number}`,
  merged_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  user: { login: "me" },
});

describe("parseGitRemote", () => {
  it.each([
    ["git@github.com:owner/repo.git", "owner", "repo"],
    ["git@github.com:owner/repo", "owner", "repo"],
    ["https://github.com/owner/repo.git", "owner", "repo"],
    ["https://github.com/owner/repo", "owner", "repo"],
    ["https://user@github.com/owner/repo.git", "owner", "repo"],
    ["ssh://git@github.com/owner/repo.git", "owner", "repo"],
    ["ssh://git@github.com:22/owner/repo.git", "owner", "repo"],
    ["https://github.com/owner/repo.with.dots.git\n", "owner", "repo.with.dots"],
  ])("parses %s", (url, owner, repo) => {
    expect(parseGitRemote(url)).toEqual({ owner, repo });
  });

  it("rejects non-GitHub remotes", () => {
    expect(parseGitRemote("git@gitlab.com:owner/repo.git")).toBeNull();
    expect(parseGitRemote("/tmp/repo.git")).toBeNull();
  });
});

describe("parsePRNumber", () => {
  it("accepts numbers, #numbers and PR URLs", () => {
    expect(parsePRNumber("42")).toBe(42);
    expect(parsePRNumber("#42")).toBe(42);
    expect(parsePRNumber("https://github.com/o/r/pull/42")).toBe(42);
    expect(parsePRNumber("https://github.com/o/r/pull/42/files")).toBe(42);
  });

  it("treats anything else as a branch name", () => {
    expect(parsePRNumber("feature/42")).toBeNull();
    expect(parsePRNumber("42-fix")).toBeNull();
  });
});

describe("PROperations", () => {
  it("fetches reviews, check runs and commit statuses in parallel and combines them", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { prs } = fakeGitHub((url) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => inFlight--, 0);
      if (url.pathname === "/repos/o/r/pulls/7") return { body: rawPR(7) };
      if (url.pathname === "/repos/o/r/pulls/7/reviews") {
        return { body: [{ id: 1, user: { login: "rev" }, state: "APPROVED", submitted_at: "2026-01-02T00:00:00Z" }] };
      }
      if (url.pathname === "/repos/o/r/commits/sha7/check-runs") {
        return {
          body: {
            total_count: 3,
            check_runs: [
              { name: "build", status: "completed", conclusion: "success", app: { id: 15368 } },
              { name: "docs", status: "completed", conclusion: "skipped" },
              { name: "test", status: "in_progress", conclusion: null },
            ],
          },
        };
      }
      if (url.pathname === "/repos/o/r/commits/sha7/status") {
        return { body: { state: "failure", total_count: 1, statuses: [{ context: "ci/lint", state: "failure" }] } };
      }
      return undefined;
    });

    const pr = await prs.getEnriched(7);
    expect(pr.reviews.map((r) => r.state)).toEqual(["APPROVED"]);
    // (Failing wins over running, as on the review app's pages.)
    expect(pr.checks).toEqual({
      state: "failure",
      total: 4,
      passed: 2,
      failed: 1,
      pending: 1,
      complete: true,
      named: [
        { name: "build", state: "success", app: 15368 },
        { name: "docs", state: "neutral", app: null },
        { name: "test", state: "pending", app: null },
        { name: "ci/lint", state: "failure" },
      ],
    });
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it("resolves numbers, URLs and branches to a PR", async () => {
    const { prs, requests } = fakeGitHub((url) => {
      if (url.pathname === "/repos/o/r/pulls/5") return { body: rawPR(5) };
      if (url.pathname === "/repos/o/r/pulls" && url.searchParams.get("head") === "o:feature") {
        return { body: url.searchParams.get("state") === "open" ? [] : [rawPR(9, "feature")] };
      }
      return undefined;
    });

    expect((await prs.resolve("#5")).number).toBe(5);
    expect((await prs.resolve("https://github.com/o/r/pull/5")).number).toBe(5);
    expect((await prs.resolve("feature")).number).toBe(9);
    expect(requests.filter((r) => r === "GET /repos/o/r/pulls")).toHaveLength(2);
  });

  it("reports a missing PR with a stable code", async () => {
    const { prs } = fakeGitHub((url) => (url.pathname === "/repos/o/r/pulls" ? { body: [] } : undefined));
    await expect(prs.resolve("nope")).rejects.toMatchObject({ code: "PR_NOT_FOUND" });
  });

  it("maps a blocked GraphQL endpoint to GRAPHQL_UNAVAILABLE", async () => {
    const { prs } = fakeGitHub((url) => {
      if (url.pathname === "/repos/o/r/pulls/3") return { body: rawPR(3) };
      if (url.pathname === "/graphql") {
        return {
          status: 403,
          body: { message: "GitHub GraphQL is not available from Claude Code sessions. Use gh api repos/{owner}/{repo}/..." },
        };
      }
      return undefined;
    });

    const error = await prs.convertToDraft(3).catch((e) => e);
    expect(error).toBeInstanceOf(PileGitHubError);
    expect(error).toMatchObject({ code: "GRAPHQL_UNAVAILABLE" });
    expect(isGraphQLUnavailable(error.cause)).toBe(true);
  });

  it("uses REST only for everyday reads", async () => {
    const { prs, requests } = fakeGitHub((url) => {
      if (url.pathname === "/repos/o/r/pulls") return { body: [rawPR(1), rawPR(2)] };
      if (url.pathname.endsWith("/reviews")) return { body: [] };
      if (url.pathname.endsWith("/check-runs")) return { body: { total_count: 0, check_runs: [] } };
      if (url.pathname.endsWith("/status")) return { body: { state: "pending", statuses: [] } };
      return undefined;
    });

    await prs.listOpenEnriched();
    expect(requests.some((r) => r.includes("graphql"))).toBe(false);
  });
});

describe("async merge (native stacks)", () => {
  const asyncBody = (status: string, details: object = {}) => ({ status, details });

  it("polls until GitHub reports the merge", async () => {
    let polls = 0;
    const { prs, requests } = fakeGitHub((url, init) => {
      if (url.pathname === "/repos/o/r/pulls/5/merge-async" && init.method === "PUT") {
        expect(JSON.parse(String(init.body))).toMatchObject({ merge_method: "squash", sha: "abc" });
        return { status: 202, body: asyncBody("pending", { uuid: "u1" }) };
      }
      if (url.pathname === "/repos/o/r/pulls/5/merge-async/u1") {
        polls++;
        return { body: polls < 2 ? asyncBody("pending", { uuid: "u1" }) : asyncBody("merged", { sha: "m1" }) };
      }
      return undefined;
    });

    const seen: string[] = [];
    const result = await prs.mergeAsyncAndWait(5, "squash", { sha: "abc", intervalMs: 1, onPoll: (r) => seen.push(r.status) });
    expect(result).toMatchObject({ status: "merged", sha: "m1" });
    expect(polls).toBe(2);
    expect(seen).toEqual(["pending", "pending"]);
    expect(requests.filter((r) => r.startsWith("PUT"))).toHaveLength(1);
  });

  it("reports a merge queue entry as enqueued", async () => {
    const { prs } = fakeGitHub((url) =>
      url.pathname === "/repos/o/r/pulls/5/merge-async" ? { status: 202, body: asyncBody("enqueued") } : undefined,
    );
    expect((await prs.mergeAsyncAndWait(5)).status).toBe("enqueued");
  });

  it("turns a failed merge into MERGE_FAILED", async () => {
    const { prs } = fakeGitHub((url) =>
      url.pathname === "/repos/o/r/pulls/5/merge-async"
        ? { status: 202, body: asyncBody("failed", { message: "Head branch was modified" }) }
        : undefined,
    );
    await expect(prs.mergeAsyncAndWait(5)).rejects.toMatchObject({ code: "MERGE_FAILED", message: expect.stringContaining("Head branch was modified") });
  });

  it("maps 409 to MERGE_IN_PROGRESS and 400 to MERGE_REJECTED", async () => {
    const busy = fakeGitHub(() => ({ status: 409, body: { message: "A merge request is already pending" } }));
    await expect(busy.prs.mergeAsync(5)).rejects.toMatchObject({ code: "MERGE_IN_PROGRESS" });
    const draft = fakeGitHub(() => ({ status: 400, body: { message: "Pull request is in draft state" } }));
    await expect(draft.prs.mergeAsync(5)).rejects.toMatchObject({ code: "MERGE_REJECTED" });
  });

  it("gives up after the timeout with MERGE_PENDING", async () => {
    const { prs } = fakeGitHub((url) =>
      url.pathname.startsWith("/repos/o/r/pulls/5/merge-async")
        ? { status: 202, body: asyncBody("pending", { uuid: "u1" }) }
        : undefined,
    );
    await expect(prs.mergeAsyncAndWait(5, "squash", { timeoutMs: 5, intervalMs: 2 })).rejects.toMatchObject({ code: "MERGE_PENDING" });
  });

  it("falls back to the async endpoint when GitHub refuses a classic merge for a stacked PR", async () => {
    const { prs, requests } = fakeGitHub((url) => {
      if (url.pathname === "/repos/o/r/pulls/5/merge") {
        return {
          status: 403,
          body: { message: "Merging stacked PRs via this endpoint is not supported. Use the asynchronous merge endpoint instead." },
        };
      }
      if (url.pathname === "/repos/o/r/pulls/5/merge-async") return { status: 202, body: asyncBody("merged") };
      return undefined;
    });
    expect(await prs.merge(5, "squash")).toBe("merged");
    expect(requests).toEqual(["PUT /repos/o/r/pulls/5/merge", "PUT /repos/o/r/pulls/5/merge-async"]);
  });

  it("says when the fallback didn't merge: queued, or not finished", async () => {
    const refusing = (status: string) =>
      fakeGitHub((url) => {
        if (url.pathname === "/repos/o/r/pulls/5/merge") return { status: 403, body: { message: "Use the asynchronous merge endpoint instead." } };
        if (url.pathname === "/repos/o/r/pulls/5/merge-async") return { status: 202, body: asyncBody(status) };
        return undefined;
      });
    expect(await refusing("enqueued").prs.merge(5)).toBe("enqueued");
    // Pending with nothing to poll: GitHub hasn't said it merged.
    expect(await refusing("pending").prs.merge(5)).toBe("pending");
  });

  it("does not fall back for other 403s", async () => {
    const { prs } = fakeGitHub(() => ({ status: 403, body: { message: "Resource not accessible by integration" } }));
    await expect(prs.merge(5)).rejects.toMatchObject({ status: 403 });
  });

  it("maps stack membership from the PR payload", async () => {
    const { prs } = fakeGitHub((url) =>
      url.pathname === "/repos/o/r/pulls/7"
        ? { body: { ...rawPR(7), stack: { number: 21, position: 3, size: 5, base: { ref: "main", sha: "x" } } } }
        : undefined,
    );
    expect((await prs.get(7)).stack).toEqual({ number: 21, position: 3, size: 5, base: "main" });
  });

  it("lists the merged PRs of a stack", async () => {
    const { prs } = fakeGitHub((url) =>
      url.pathname === "/repos/o/r/stacks/21"
        ? {
            body: {
              number: 21,
              pull_requests: [
                { number: 1, merged_at: "2026-01-01T00:00:00Z", head: { ref: "a" } },
                { number: 2, merged_at: "2026-01-01T00:00:00Z", head: { ref: "b" } },
                { number: 3, merged_at: null, head: { ref: "c" } },
              ],
            },
          }
        : undefined,
    );
    expect(await prs.getMergedInStack(21)).toEqual([
      { number: 1, branch: "a" },
      { number: 2, branch: "b" },
    ]);
  });
});

describe("createOctokit logging", () => {
  it("drops Octokit's per-request lines (304s from the ETag cache) and keeps other errors", async () => {
    const { createOctokit } = await import("../src/client.js");
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    try {
      const octokit = createOctokit("token");
      octokit.log.error("GET /repos/o/r/pulls/1/files?per_page=100 - 304 with id CC14:1618C7 in 361ms");
      octokit.log.error("Something else broke");
    } finally {
      console.error = original;
    }
    expect(errors).toEqual(["Something else broke"]);
  });
});

describe("blockingReasons", () => {
  const clean = { draft: false, checks: { state: "success", total: 1, failed: 0, pending: 0 }, changesRequested: false, mergeable: true, mergeableState: "clean" };

  it("treats GitHub's blocked as blocking even without conflicts", () => {
    expect(blockingReasons({ ...clean, mergeableState: "blocked" }).map((r) => r.message)).toEqual(["Blocked by branch protection rules"]);
    expect(blockingReasons({ ...clean, mergeableState: "blocked", reviewRequired: true }).map((r) => r.message)).toEqual(["Needs an approving review"]);
    expect(blockingReasons(clean)).toEqual([]);
  });
});

describe("syncStack (GitHub's native stacks)", () => {
  /** A GitHub with native stacks: stack 21 holds `holds` (bottom first, open), unless null. */
  const github = (holds: number[] | null, status?: number) => {
    const writes: Array<[string, unknown]> = [];
    const stackBody = (prs: number[]) => ({ number: 21, pull_requests: prs.map((n) => ({ number: n, merged_at: null, head: { ref: `b${n}` } })) });
    const fake = fakeGitHub((url, init) => {
      if (status) return { status, body: { message: "Not Found" } };
      const body = init.body ? JSON.parse(String(init.body)) : null;
      if (init.method === "POST") writes.push([url.pathname, body?.pull_requests ?? null]);
      if (url.pathname === "/repos/o/r/stacks/21" && holds) return { body: stackBody(holds) };
      if (url.pathname === "/repos/o/r/stacks" && init.method === "POST") return { status: 201, body: { ...stackBody(body.pull_requests), number: 22 } };
      if (url.pathname === "/repos/o/r/stacks/21/add") return { body: stackBody([...holds!, ...body.pull_requests]) };
      if (url.pathname === "/repos/o/r/stacks/21/unstack") return { body: stackBody([]) };
      return undefined;
    });
    return { ...fake, writes };
  };
  const link = (n: number, inStack = false) => ({ number: n, branch: `b${n}`, stack: inStack ? { number: 21, position: 1, size: 2, base: "main" } : null });

  it("creates a stack of the chain, bottom first", async () => {
    const { prs, writes } = github(null);
    expect(await syncStack(prs, [link(1), link(2), link(3)])).toEqual({ action: "created", stackNumber: 22, prs: [1, 2, 3] });
    expect(writes).toEqual([["/repos/o/r/stacks", [1, 2, 3]]]);
  });

  it("puts new PRs on top of the existing stack", async () => {
    const { prs, writes } = github([1, 2]);
    expect((await syncStack(prs, [link(1, true), link(2, true), link(3)])).action).toBe("extended");
    expect(writes).toEqual([["/repos/o/r/stacks/21/add", [3]]]);
  });

  it("leaves the stack alone when the chain is it, or its lower part", async () => {
    for (const chain of [[link(1, true), link(2, true), link(3, true)], [link(1, true), link(2, true)]]) {
      const { prs, writes } = github([1, 2, 3]);
      expect((await syncStack(prs, chain)).action).toBe("unchanged");
      expect(writes).toEqual([]);
    }
  });

  it("keeps the stack when a sibling branch holds it (GitHub stacks can't branch)", async () => {
    const { prs, writes } = github([1, 2]);
    const result = await syncStack(prs, [link(1, true), link(3)], { isSibling: (branch, parent) => branch === "b2" && parent === "b1" });
    expect(result).toEqual({ action: "diverged", stackNumber: 21, outside: [3] });
    expect(writes).toEqual([]);
  });

  it("rebuilds the stack when pile's order changed", async () => {
    const { prs, writes } = github([1, 3]);
    expect((await syncStack(prs, [link(1, true), link(2), link(3, true)])).action).toBe("rebuilt");
    expect(writes).toEqual([["/repos/o/r/stacks/21/unstack", null], ["/repos/o/r/stacks", [1, 2, 3]]]);
  });

  it("skips one PR, and says so when GitHub has no stacks here", async () => {
    expect((await syncStack(github(null).prs, [link(1)])).action).toBe("skipped");
    expect(await syncStack(github(null, 404).prs, [link(1), link(2)])).toEqual({ action: "skipped", reason: "GitHub stacks aren't available for this repository" });
  });
});


describe("required checks", () => {
  const required = new Set(["build", "unit tests"]);
  const signals = (checks: Array<{ name: string; state: "success" | "neutral" | "failure" | "pending" }>) => {
    const failed = checks.filter((c) => c.state === "failure").length;
    const pending = checks.filter((c) => c.state === "pending").length;
    return {
      draft: false,
      changesRequested: false,
      mergeable: true,
      mergeableState: "unstable",
      checks: { state: failed ? "failure" : pending ? "pending" : "success", total: checks.length, failed, pending, required: requiredSummary(checks, required) },
    };
  };

  it("doesn't block on optional checks failing, and says so", () => {
    const s = signals([
      { name: "build", state: "success" },
      { name: "unit tests", state: "success" },
      { name: "lint", state: "failure" },
      { name: "flaky e2e", state: "pending" },
    ]);
    expect(blockingReasons(s)).toEqual([]);
    expect(mergeWarnings(s)).toEqual(["1 optional check failing (not required to merge)"]);
  });

  it("blocks on a required check failing, naming it", () => {
    const s = signals([{ name: "build", state: "success" }, { name: "unit tests", state: "failure" }]);
    expect(blockingReasons(s).map((r) => r.message)).toEqual(["Required check failing: unit tests"]);
  });

  it("waits for required checks that are running or haven't reported", () => {
    expect(blockingReasons(signals([{ name: "build", state: "pending" }])).map((r) => r.message)).toEqual(["Waiting for required checks: build, unit tests"]);
  });

  it("counts skipped and neutral as passed, and a repeated name by its worst", () => {
    expect(requiredSummary([{ name: "build", state: "neutral" }, { name: "unit tests", state: "success" }], required)).toEqual({ failing: [], waiting: [], optionalFailing: 0 });
    expect(requiredSummary([{ name: "build", state: "success" }, { name: "build", state: "failure" }, { name: "unit tests", state: "success" }], required).failing).toEqual(["build"]);
  });

  it("warns rather than waits for required checks a PR off the trunk never ran", () => {
    const s = requiredSummary([{ name: "build", state: "success" }], required, false);
    expect(s).toEqual({ failing: [], waiting: [], unreported: ["unit tests"], optionalFailing: 0 });
    const signal = { ...signals([{ name: "build", state: "success" }]), checks: { state: "success", total: 1, failed: 0, pending: 0, required: s } };
    expect(blockingReasons(signal)).toEqual([]);
    expect(mergeWarnings(signal)).toEqual(["Required check not run yet (they run once it's on the trunk): unit tests"]);
    // Running or failing still blocks.
    expect(requiredSummary([{ name: "unit tests", state: "pending" }], required, false)).toEqual({ failing: [], waiting: ["unit tests"], unreported: ["build"], optionalFailing: 0 });
  });

  it("counts optional failures by name, not by run", () => {
    // build (required) fails in two workflows; lint (optional) fails twice too.
    const s = requiredSummary([{ name: "build", state: "failure" }, { name: "build", state: "failure" }, { name: "lint", state: "failure" }, { name: "lint", state: "failure" }], required);
    expect(s.optionalFailing).toBe(1);
  });

  it("falls back to every check counting when the required ones aren't known", () => {
    const s = { ...signals([{ name: "lint", state: "failure" }]), checks: { state: "failure", total: 1, failed: 1, pending: 0 } };
    expect(blockingReasons(s).map((r) => r.message)).toEqual(["CI checks failing (1/1 failed)"]);
    expect(mergeWarnings(s)).toEqual([]);
  });
});

describe("fetchRequiredChecks", () => {
  const api = (branch: unknown, rules: unknown | number) =>
    new Octokit({
      request: {
        fetch: async (url: string) => {
          const path = new URL(url).pathname;
          const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
          if (path.includes("/rules/branches/")) return typeof rules === "number" ? json({ message: "x" }, rules) : json(rules);
          return json(branch);
        },
      },
    });
  const read = (branch: unknown, rules: unknown | number = []) => fetchRequiredChecks(api(branch, rules), "o", "r", "main").then((s) => (s ? [...s].sort() : s));

  it("reads branch protection and rulesets together", async () => {
    const protectedMain = { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "non_admins", contexts: ["build"] } } };
    const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "unit tests" }] } }, { type: "pull_request" }];
    expect(await read(protectedMain, rules)).toEqual(["build", "unit tests"]);
  });

  it("requires nothing on an unprotected branch, or with required checks turned off", async () => {
    expect(await read({ protected: false })).toEqual([]);
    expect(await read({ protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "off", contexts: [] } } })).toEqual([]);
  });

  it("doesn't know when the rules are hidden, or can't be read", async () => {
    expect(await read({ protected: true })).toBeNull();
    expect(await read({ protected: false }, 403)).toBeNull();
  });

  it("doesn't know when rulesets require workflows or code scanning (their checks aren't named)", async () => {
    expect(await read({ protected: false }, [{ type: "workflows", parameters: { workflows: [{ path: ".github/workflows/scan.yml" }] } }])).toBeNull();
    expect(await read({ protected: false }, [{ type: "code_scanning" }])).toBeNull();
  });

  it("does without rulesets where GitHub has none (404)", async () => {
    expect(await read({ protected: false }, 404)).toEqual([]);
  });

  it("knows which app must report a check, where every rule requiring it names the same one", async () => {
    const protectedMain = {
      protected: true,
      protection: {
        enabled: true,
        required_status_checks: {
          enforcement_level: "non_admins",
          contexts: ["build", "deploy", "docs", "e2e"],
          checks: [
            { context: "build", app_id: 15368 },
            { context: "deploy", app_id: -1 },
            { context: "docs", app_id: null },
            { context: "e2e", app_id: 15368 },
          ],
        },
      },
    };
    const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "unit tests", integration_id: 15368 }, { context: "e2e", integration_id: 42 }] } }];
    const required = await fetchRequiredChecks(api(protectedMain, rules), "o", "r", "main");
    expect([...required!].sort()).toEqual(["build", "deploy", "docs", "e2e", "unit tests"]);
    // (-1 and none: any app; two rules naming different apps for e2e: by name only.)
    expect(Object.fromEntries(required!.apps!)).toEqual({ build: 15368, "unit tests": 15368 });
    // A rule taking any app doesn't undo another's pin: the pinned app's run meets both.
    const both = await fetchRequiredChecks(
      api(
        { protected: true, protection: { enabled: true, required_status_checks: { enforcement_level: "non_admins", contexts: ["build"], checks: [{ context: "build", app_id: 15368 }] } } },
        [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }],
      ),
      "o",
      "r",
      "main",
    );
    expect(Object.fromEntries(both!.apps!)).toEqual({ build: 15368 });
  });
});

describe("judging checks by the required ones", () => {
  const status = (named: Array<{ name: string; state: "success" | "failure" | "pending"; app?: number | null }>, complete = true) => ({
    state: "success" as const,
    total: named.length,
    passed: 0,
    failed: named.filter((c) => c.state === "failure").length,
    pending: 0,
    named,
    complete,
  });

  it("counts a required check only from the app the rules name (others' of that name are optional)", () => {
    const required = Object.assign(new Set(["build"]), { apps: new Map([["build", 15368]]) });
    // Another app's "build" passed: the required one hasn't reported.
    expect(requiredSummary([{ name: "build", state: "success", app: 7 }], required)).toMatchObject({ failing: [], waiting: ["build"] });
    // ...or failed: it's optional, and the required one passed.
    expect(requiredSummary([{ name: "build", state: "failure", app: 7 }, { name: "build", state: "success", app: 15368 }], required)).toEqual({ failing: [], waiting: [], optionalFailing: 1 });
    // A commit status (no app known: Vercel, CircleCI) counts by name, or it'd be waited for for good.
    expect(requiredSummary([{ name: "build", state: "success" }], required)).toMatchObject({ failing: [], waiting: [] });
  });

  it("judges only checks read in full, against rules that require some", () => {
    const required = new Set(["build"]);
    expect(judgeChecks(status([{ name: "lint", state: "failure" }]), required, true).required).toMatchObject({ failing: [], waiting: ["build"], optionalFailing: 1 });
    // Not every check read: one not read would look "not reported". Every check counts.
    expect(judgeChecks(status([{ name: "lint", state: "failure" }], false), required, true).required).toBeNull();
    // Rules unknown, or requiring none: every check counts.
    expect(judgeChecks(status([{ name: "lint", state: "failure" }]), null, true).required).toBeNull();
    expect(judgeChecks(status([{ name: "lint", state: "failure" }]), new Set(), true).required).toBeNull();
  });
});

describe("auto-merge", () => {
  /** An Octokit whose GraphQL endpoint answers with the given errors (HTTP 200, like GitHub). */
  const octokitAnswering = (messages: string[] | null, sent: Array<{ query: string; variables: Record<string, unknown> }> = []) =>
    new Octokit({
      auth: "token",
      request: {
        fetch: async (_input: string | URL, init: RequestInit = {}) => {
          sent.push(JSON.parse(String(init.body)));
          const body = messages ? { data: null, errors: messages.map((message) => ({ message })) } : { data: {} };
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    });

  it("sends the merge method in GitHub's spelling, and turns it off by node id", async () => {
    const sent: Array<{ query: string; variables: Record<string, unknown> }> = [];
    await enableAutoMerge(octokitAnswering(null, sent), "PR_1", "squash");
    await disableAutoMerge(octokitAnswering(null, sent), "PR_1");
    expect(sent[0].query).toContain("enablePullRequestAutoMerge");
    expect(sent[0].variables).toEqual({ id: "PR_1", mergeMethod: "SQUASH" });
    expect(sent[1].query).toContain("disablePullRequestAutoMerge");
    expect(sent[1].variables).toEqual({ id: "PR_1" });
  });

  it("in a GitHub stack, asks for the stack (GitHub refuses a stacked PR's own), and only there", async () => {
    const sent: Array<{ query: string; variables: Record<string, unknown> }> = [];
    await enableAutoMerge(octokitAnswering(null, sent), "PR_2", "squash", { stack: true });
    await disableAutoMerge(octokitAnswering(null, sent), "PR_1", { stack: true });
    await enableAutoMerge(octokitAnswering(null, sent), "PR_3", "merge", { stack: false });
    await disableAutoMerge(octokitAnswering(null, sent), "PR_3");
    expect(sent[0].query).toMatch(/enablePullRequestAutoMerge\(input: \{[^}]*includeStack: \$includeStack/);
    expect(sent[0].variables).toEqual({ id: "PR_2", mergeMethod: "SQUASH", includeStack: true });
    expect(sent[1].query).toMatch(/disablePullRequestAutoMerge\(input: \{[^}]*includeStack: \$includeStack/);
    expect(sent[1].variables).toEqual({ id: "PR_1", includeStack: true });
    // (Elsewhere as before: GitHub Enterprise versions without stacks don't know the field.)
    for (const other of sent.slice(2)) {
      expect(other.query).not.toContain("includeStack");
      expect(other.variables).not.toHaveProperty("includeStack");
    }
  });

  it("says a stack can be merged now, and a stack busy with another change, in plain words (as answered live)", async () => {
    const clean = await enableAutoMerge(octokitAnswering(["Auto-merge is not needed because all requested pull requests are already mergeable"]), "PR_2", "squash", { stack: true }).catch((e) => e);
    expect(clean).toMatchObject({ code: "ALREADY_CLEAN", message: "The stack can be merged now" });
    const busy = await enableAutoMerge(octokitAnswering(["Another stack operation is in progress. Please try again."]), "PR_3", "squash", { stack: true }).catch((e) => e);
    expect(busy).toMatchObject({ code: "STACK_BUSY", message: "GitHub is still busy with another change to this stack: try again in a moment" });
  });

  it("answers with what GitHub says the PR's auto-merge is now", async () => {
    const answering = (data: unknown) =>
      new Octokit({ auth: "token", request: { fetch: async () => new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } }) } });
    const request = { enabledAt: "2026-11-01T00:00:00Z", mergeMethod: "REBASE", enabledBy: { login: "me" } };
    expect(await enableAutoMerge(answering({ enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: request } } }), "PR_1", "rebase")).toEqual({ method: "rebase", enabledBy: "me", enabledAt: "2026-11-01T00:00:00Z" });
    expect(await disableAutoMerge(answering({ disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } }), "PR_1")).toBeNull();
  });

  it("says when the repository doesn't allow auto-merge", async () => {
    const error = await enableAutoMerge(octokitAnswering(["Pull request Auto merge is not allowed for this repository"]), "PR_1", "merge").catch((e) => e);
    expect(error).toBeInstanceOf(PileGitHubError);
    expect(error).toMatchObject({ code: "AUTO_MERGE_NOT_ALLOWED", message: "Merge when ready is off for this repository (Settings → General → Allow auto-merge)" });
  });

  it("says when GitHub won't turn it off (as answered live while merging), however it's worded", async () => {
    for (const message of ["Can't disable auto-merge for this pull request.", "Can’t disable auto-merge for this pull request.", "Cannot disable auto-merge"]) {
      const error = await disableAutoMerge(octokitAnswering([message]), "PR_1").catch((e) => e);
      expect(error).toMatchObject({ code: "CANT_DISABLE", message: "GitHub wouldn't turn it off (it may be merging the PR right now)" });
    }
  });

  it("doesn't take a rate limit on GraphQL for GraphQL being blocked", () => {
    const limited = Object.assign(new Error("You have exceeded a secondary rate limit - https://docs.github.com/graphql/overview/rate-limits-and-node-limits-for-the-graphql-api"), { status: 403 });
    expect(isGraphQLUnavailable(limited)).toBe(false);
    // (A refusal that names GraphQL only in its link still counts: a proxy may answer so.)
    const linked = Object.assign(new Error("Forbidden - https://docs.github.com/graphql"), { status: 403 });
    expect(isGraphQLUnavailable(linked)).toBe(true);
    const named = Object.assign(new Error("GraphQL rate limit exceeded"), { status: 403 });
    expect(isGraphQLUnavailable(named)).toBe(false);
  });

  it("says when the PR can be merged right now", async () => {
    const error = await enableAutoMerge(octokitAnswering(["Pull request is in clean status"]), "PR_1", "merge").catch((e) => e);
    expect(error).toMatchObject({ code: "ALREADY_CLEAN", message: "It can be merged now" });
  });

  it("treats an unstable or has-hooks PR as mergeable now too", async () => {
    for (const message of ["Pull request is in unstable status", "Pull request is in has_hooks status"]) {
      expect(await enableAutoMerge(octokitAnswering([message]), "PR_1", "merge").catch((e) => e)).toMatchObject({ code: "ALREADY_CLEAN", message: "It can be merged now" });
    }
  });

  it("passes any other message through", async () => {
    const error = await enableAutoMerge(octokitAnswering(["Something else went wrong"]), "PR_1", "rebase").catch((e) => e);
    expect(error).toMatchObject({ code: "AUTO_MERGE_FAILED", message: "Something else went wrong" });
  });
});

describe("readCommitChecks", () => {
  /** Check runs answer `status` (and count their requests); statuses answer empty. */
  const api = (status: number, headers: Record<string, string> = {}) => {
    let runs = 0;
    const octokit = new Octokit({
      request: {
        retries: 0,
        fetch: async (url: string) => {
          const path = new URL(url).pathname;
          const json = (body: unknown, code = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json", ...extra } });
          if (path.endsWith("/check-runs")) {
            runs++;
            return json({ message: "Resource not accessible by personal access token" }, status, headers);
          }
          return json({ state: "success", total_count: 0, statuses: [] });
        },
      },
    });
    return { octokit, runs: () => runs };
  };

  it("doesn't ask again when GitHub refuses the token (no Checks access), and says so", async () => {
    const { octokit, runs } = api(403);
    const read = await readCommitChecks(octokit, { owner: "o", repo: "r" }, "sha");
    expect(read).toMatchObject({ complete: false, denied: true });
    expect(runs()).toBe(1);
  });

  it("tries the first page alone after a failure that may pass, and doesn't call it refused", async () => {
    const { octokit, runs } = api(502);
    expect(await readCommitChecks(octokit, { owner: "o", repo: "r" }, "sha")).toMatchObject({ complete: false, denied: false });
    expect(runs()).toBe(2);
    // A rate limit (a 403 too) will pass.
    const limited = api(403, { "x-ratelimit-remaining": "0" });
    expect(await readCommitChecks(limited.octokit, { owner: "o", repo: "r" }, "sha")).toMatchObject({ complete: false, denied: false });
  });
});


describe("merging at the head judged", () => {
  it("sends the head commit, so GitHub refuses a branch that moved since", async () => {
    const bodies: unknown[] = [];
    const octokit = new Octokit({
      request: {
        fetch: async (_url: string, init: RequestInit = {}) => {
          bodies.push(JSON.parse(String(init.body ?? "{}")));
          return new Response(JSON.stringify({ merged: true }), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    });
    const prs = new PROperations(createGitHubClient({ token: "", owner: "o", repo: "r", octokit }));
    await prs.merge(7, "squash", "abc123");
    expect(bodies[0]).toMatchObject({ merge_method: "squash", sha: "abc123" });
  });
});

describe("OfflineQueueProcessor: a queued create_pr", () => {
  const op = (payload: Record<string, unknown>) => ({ operations: [{ id: "1", type: "create_pr" as const, payload, createdAt: "", retries: 0 }] });
  const cache = { cachePR: () => {} } as never;

  it("opens the PR and says which one it opened", async () => {
    const created: unknown[] = [];
    const prs = {
      findByBranch: async () => null,
      create: async (c: unknown) => (created.push(c), { number: 12, title: "T", body: "B" }),
      requestReviewers: async () => {},
    } as never;
    const result = await new OfflineQueueProcessor({ prs, cache, maxRetries: 3 }).process(op({ branch: "a", title: "T", body: "B", base: "main" }) as never, () => {}, () => {});
    expect(created).toHaveLength(1);
    expect(result.results[0]).toMatchObject({ success: true, pr: { number: 12, title: "T", body: "B" } });
  });

  it("takes the PR already open for the branch (queued when GitHub couldn't be asked), instead of a second one", async () => {
    const calls: unknown[] = [];
    const open = { number: 7, title: "Existing", body: "theirs", base: { ref: "merged-parent" } };
    const prs = {
      findByBranch: async () => open,
      create: async () => {
        throw new Error("A pull request already exists");
      },
      update: async (c: { base: string }) => (calls.push(c), { ...open, base: { ref: c.base } }),
      requestReviewers: async (n: number, r: string[]) => void calls.push({ n, r }),
    } as never;
    const result = await new OfflineQueueProcessor({ prs, cache, maxRetries: 3 }).process(op({ branch: "a", title: "T", body: "B", base: "main", reviewers: ["bob"] }) as never, () => {}, () => {});
    expect(result.results[0]).toMatchObject({ success: true, pr: { number: 7, existed: true, note: expect.stringMatching(/#7 was already open for a, so the queued PR wasn't opened \(and bob weren't asked\)/) } });
    // Not retargeted to the base it was queued with (out of date by now, perhaps), nor asked again.
    expect(calls).toEqual([]);
    // One an earlier try of the op opened (it says what the op does) gets the reviewers that try missed.
    const mine = { ...open, title: "T", body: "B" };
    const again = await new OfflineQueueProcessor({ prs: { ...(prs as object), findByBranch: async () => mine } as never, cache, maxRetries: 3 }).process(
      op({ branch: "a", title: "T", body: "B", base: "main", reviewers: ["bob"] }) as never,
      () => {},
      () => {},
    );
    expect(again.results[0]).toMatchObject({ success: true, pr: { number: 7, existed: true } });
    expect(calls).toEqual([{ n: 7, r: ["bob"] }]);
    // Renamed by an earlier, cut-off replay: known as pile's own from the draft's note.
    calls.length = 0;
    const renamed = await new OfflineQueueProcessor({ prs: { ...(prs as object), findByBranch: async () => ({ ...mine, title: "New" }) } as never, cache, maxRetries: 3, ownsPR: (b, n) => b === "a" && n === 7 }).process(
      op({ branch: "a", title: "T", body: "B", base: "main", reviewers: ["bob"] }) as never,
      () => {},
      () => {},
    );
    expect(renamed.results[0]).toMatchObject({ success: true });
    expect(calls).toEqual([{ n: 7, r: ["bob"] }]);
  });
});

describe("OfflineQueueProcessor: after an op goes through", () => {
  it("runs the follow-up before the op leaves the queue, and a failing follow-up doesn't fail the op", async () => {
    const order: string[] = [];
    const prs = {
      findByBranch: async () => null,
      create: async () => ({ number: 5, title: "T", body: "B" }),
    } as never;
    const ops = { operations: ["1", "2"].map((id) => ({ id, type: "create_pr" as const, payload: { branch: `b${id}`, title: "T", body: "B", base: "main" }, createdAt: "", retries: 0 })) };
    const result = await new OfflineQueueProcessor({ prs, cache: { cachePR: () => {} } as never, maxRetries: 3 }).process(
      ops as never,
      (id) => void order.push(`removed ${id}`),
      () => {},
      async (op, pr) => {
        order.push(`finished ${op.id} #${pr?.number}`);
        if (op.id === "2") throw new Error("upload failed");
      },
    );
    expect(order).toEqual(["finished 1 #5", "removed 1", "finished 2 #5", "removed 2"]);
    expect(result.processed).toBe(2);
  });
});

describe("OfflineQueueProcessor: reviewers", () => {
  it("opens the PR (and goes through) when GitHub won't take a reviewer", async () => {
    const prs = {
      findByBranch: async () => null,
      create: async () => ({ number: 9, title: "T", body: "B" }),
      requestReviewers: async () => {
        throw new Error("Reviews may only be requested from collaborators");
      },
    } as never;
    {
      const done: string[] = [];
      const result = await new OfflineQueueProcessor({ prs, cache: { cachePR: () => {} } as never, maxRetries: 3 }).process(
        { operations: [{ id: "1", type: "create_pr", payload: { branch: "a", title: "T", body: "B", base: "main", reviewers: ["nobody"] }, createdAt: "", retries: 0 }] } as never,
        (id, ok) => void (ok && done.push(id)),
        () => {},
      );
      expect(result.results[0]).toMatchObject({ success: true, pr: { number: 9, note: expect.stringMatching(/Couldn't request nobody on #9/) } });
      expect(done).toEqual(["1"]);
    }
  });
});

describe("OfflineQueueProcessor: reviewers on a flaky network", () => {
  it("fails the op (to be retried) when asking the reviewers hits a network error", async () => {
    const prs = {
      findByBranch: async () => null,
      create: async () => ({ number: 9, title: "T", body: "B" }),
      requestReviewers: async () => {
        throw new Error("socket hang up (ECONNRESET)");
      },
    } as never;
    const retried: string[] = [];
    const result = await new OfflineQueueProcessor({ prs, cache: { cachePR: () => {} } as never, maxRetries: 3 }).process(
      { operations: [{ id: "1", type: "create_pr", payload: { branch: "a", title: "T", body: "B", base: "main", reviewers: ["bob"] }, createdAt: "", retries: 0 }] } as never,
      () => {},
      (id) => void retried.push(id),
    );
    expect(result.results[0].success).toBe(false);
    expect(retried).toEqual(["1"]);
  });
});
