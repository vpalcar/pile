import { describe, expect, it } from "vitest";
import { createPile } from "@pile/core";
import { createGitHubClient, createPROperations, type GitHubInstance, type PullRequest } from "@pile/github";
import { ReviewService } from "../src/review/service.js";
import { mergeRules, mergingNow, planStackMerge, readStep } from "../src/utils/merge-plan.js";
import { fakeGitHub } from "./fake-github.js";
import { createCliRepo } from "./helpers.js";

/**
 * `pile merge` and the review app's merge button judge a stack by the same rules: the
 * fake repo's #1 (on main) ← #2 ← #3 is judged both ways and the answers compared.
 */
type Fake = ReturnType<typeof fakeGitHub>;
type Checks = Array<[string, string | null]>;

const withChecks = (fake: Fake, number: number, checks: Checks) => {
  fake.prs[number - 1].checks = checks.map(([name, conclusion]) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion }));
};

/** The fake repo as `pile merge` sees it: PRs read through @pile/github's own operations. */
const cliGitHub = (fake: Fake): GitHubInstance => {
  const client = createGitHubClient({ token: "", owner: "o", repo: "r", octokit: fake.github.client.api });
  return { client, prs: createPROperations(client) } as unknown as GitHubInstance;
};

/** What `pile merge` decides for the stack up to `top`: the blockers (each "#n: why") and warnings. */
async function cli(fake: Fake, top: number) {
  const github = cliGitHub(fake);
  const entries = await Promise.all(Array.from({ length: top }, (_, i) => github.prs.getEnriched(i + 1).then((pr) => ({ branch: pr.head.ref, pr }))));
  const plan = planStackMerge(entries, { required: await mergeRules(github, "main"), landsOn: "main" });
  return {
    blockers: plan.blocked ? plan.blocked.reasons.map((r) => `#${plan.blocked!.pr.number}: ${r.message}`) : [],
    warnings: plan.warnings,
  };
}

/** What the review app's merge button says for the stack up to `top` (the PR alone for #1). */
async function app(fake: Fake, top: number) {
  const detail = await new ReviewService(await createPile(createCliRepo().dir), fake.github).detail({ kind: "pr", number: top });
  if (top === 1) return { blockers: detail.merge!.single.blockers.map((b) => `#1: ${b}`), warnings: detail.merge!.single.warnings.map((w) => `#1: ${w}`) };
  return { blockers: detail.merge!.stack!.blockers, warnings: detail.merge!.stack!.warnings };
}

const scenario = (options: Parameters<typeof fakeGitHub>[0], checks: Record<number, Checks>, fail?: (fake: Fake) => void) => {
  const fake = fakeGitHub(options);
  for (const p of fake.prs.slice(0, 3)) p.author = "me";
  for (const [n, c] of Object.entries(checks)) withChecks(fake, Number(n), c);
  fail?.(fake);
  return fake;
};

describe("pile merge and the review app agree", () => {
  const cases: Array<{ name: string; top: number; fake: () => Fake; blocked: RegExp | null; warning?: RegExp }> = [
    {
      name: "only an optional check failing: merges, with a warning",
      top: 2,
      fake: () => scenario({ prs: 3, required: ["build"] }, { 1: [["build", "success"], ["lint", "failure"]], 2: [["build", "success"]] }),
      blocked: null,
      warning: /#1: 1 optional check failing/,
    },
    {
      name: "a required check failing: blocked",
      top: 2,
      fake: () => scenario({ prs: 3, required: ["build"] }, { 1: [["build", "success"]], 2: [["build", "failure"], ["lint", "success"]] }),
      blocked: /^#2: Required check failing: build$/,
    },
    {
      name: "a required check running: blocked",
      top: 1,
      fake: () => scenario({ prs: 3, required: ["build", "test"] }, { 1: [["build", "success"], ["test", null]] }),
      blocked: /^#1: Waiting for required check: test$/,
    },
    {
      name: "a required check not started on the trunk: blocked",
      top: 1,
      fake: () => scenario({ prs: 3, required: ["build", "e2e"] }, { 1: [["build", "success"]] }),
      blocked: /^#1: Waiting for required check: e2e$/,
    },
    {
      name: "a required check never run above the bottom (CI only into main): blocked, merge from the bottom",
      top: 3,
      fake: () => scenario({ prs: 3, required: ["build"] }, { 1: [["build", "success"]], 2: [["build", "success"]], 3: [] }),
      blocked: /^#3: Required check not run yet: build \(merge from the bottom, one PR at a time\)$/,
    },
    {
      name: "a required check never run above the bottom of a GitHub stack: waited for (GitHub judges it as on the trunk)",
      top: 3,
      fake: () => scenario({ prs: 3, required: ["build"], nativeStacks: [[1, 2, 3]] }, { 1: [["build", "success"]], 2: [["build", "success"]], 3: [] }),
      blocked: /^#3: Waiting for required check: build$/,
    },
    {
      name: "rules unreadable: every check counts",
      top: 1,
      fake: () => scenario({ prs: 3, required: null }, { 1: [["build", "success"], ["lint", "failure"]] }),
      blocked: /^#1: CI checks failing \(1\/2 failed\)$/,
    },
    {
      name: "nothing required (unprotected): every check counts",
      top: 2,
      fake: () => scenario({ prs: 3 }, { 1: [["build", "success"]], 2: [["lint", "failure"]] }),
      blocked: /^#2: CI checks failing \(1\/1 failed\)$/,
    },
    {
      name: "a PR below the top whose checks can't be read (no Checks access): blocked",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: ["build"], graphql: false }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 100),
        ),
      // (Refused, not failed: trying again won't help, and it says what will.)
      blocked: /^#1: This token can't read the checks \(no access to check runs or commit statuses\), so the stack can't be judged: merge one PR at a time, or on GitHub$/,
    },
    {
      name: "the top PR's checks refused (no Checks access): a stack merge is blocked, saying what to do instead",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: ["build"], graphql: false }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[1].sha}/check-runs`, 403, 100),
        ),
      blocked: /^#2: This token can't read the checks/,
    },
    {
      name: "a PR below the top whose checks read failed (an outage): blocked, try again",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: ["build"], graphql: false }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100),
        ),
      blocked: /^#1: Couldn't read every check; try again in a moment$/,
    },
    {
      name: "the top PR's checks can't be read (a failed read): a stack merge is blocked, as GitHub could refuse it halfway",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: ["build"], graphql: false }, { 1: [["build", "success"]], 2: [["build", "failure"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[1].sha}/check-runs`, 502, 100),
        ),
      blocked: /^#2: Couldn't read every check; try again in a moment$/,
    },
    {
      name: "rules unreadable and a PR's checks not read either: a stack merge is blocked (a required one may be among them)",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: null, graphql: false }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100),
        ),
      blocked: /^#1: Couldn't read every check; try again in a moment$/,
    },
    {
      name: "an unprotected trunk and a PR's checks refused: a stack merge isn't blocked by them (none could be required)",
      top: 2,
      fake: () =>
        scenario({ prs: 3, graphql: false }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 100),
        ),
      blocked: null,
    },
    {
      name: "a GitHub stack whose checks can't be read: not blocked for it (GitHub merges it at once, it can't stop halfway)",
      top: 2,
      fake: () =>
        scenario({ prs: 3, required: ["build"], graphql: false, nativeStacks: [[1, 2, 3]] }, { 1: [["build", "success"]], 2: [["build", "success"]] }, (fake) =>
          fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 100),
        ),
      blocked: null,
    },
    {
      name: "a required check reported by another app than the one required: still waited for",
      top: 1,
      fake: () => {
        const fake = scenario({ prs: 3, required: ["build"], requiredApps: { build: 15368 } }, {});
        fake.prs[0].checks = [{ name: "build", status: "completed", conclusion: "success", app: 999 }];
        return fake;
      },
      blocked: /^#1: Waiting for required check: build$/,
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const [fromCli, fromApp] = [await cli(c.fake(), c.top), await app(c.fake(), c.top)];
      if (c.blocked) {
        expect(fromCli.blockers.some((b) => c.blocked!.test(b)), JSON.stringify(fromCli)).toBe(true);
        expect(fromApp.blockers.some((b) => c.blocked!.test(b)), JSON.stringify(fromApp)).toBe(true);
      } else {
        expect(fromCli.blockers).toEqual([]);
        expect(fromApp.blockers).toEqual([]);
      }
      if (c.warning) {
        expect(fromCli.warnings.some((w) => c.warning!.test(w)), JSON.stringify(fromCli)).toBe(true);
        expect(fromApp.warnings.some((w) => c.warning!.test(w)), JSON.stringify(fromApp)).toBe(true);
      }
    });
  }
});

describe("planStackMerge", () => {
  const pr = (number: number, base: string, checks: Array<[string, "success" | "failure" | "pending"]>, extra: Partial<PullRequest> = {}): PullRequest =>
    ({
      number,
      title: `PR ${number}`,
      state: "open",
      draft: false,
      head: { ref: `b${number}`, sha: `s${number}` },
      base: { ref: base },
      mergeable: true,
      mergeable_state: "clean",
      reviews: [],
      checks: {
        state: checks.some(([, s]) => s === "failure") ? "failure" : checks.some(([, s]) => s === "pending") ? "pending" : checks.length ? "success" : null,
        total: checks.length,
        passed: checks.filter(([, s]) => s === "success").length,
        failed: checks.filter(([, s]) => s === "failure").length,
        pending: checks.filter(([, s]) => s === "pending").length,
        named: checks.map(([name, state]) => ({ name, state })),
        complete: true,
      },
      ...extra,
    }) as unknown as PullRequest;
  const required = new Set(["build"]);

  it("in a GitHub stack, waits for a required check not run above the bottom (GitHub judges each PR as on the trunk)", () => {
    // (Seen live on pile-sandbox: #58, based on an unprotected branch in a GitHub stack, is
    // BLOCKED until "build" and "unit tests" report on it.)
    const stack = { number: 7, position: 2, size: 2, base: "main" };
    const plan = planStackMerge(
      [
        { branch: "b1", pr: pr(1, "main", [["build", "success"]], { stack: { ...stack, position: 1 } }) },
        { branch: "b2", pr: pr(2, "b1", [], { stack }) },
      ],
      { required, landsOn: "main" },
    );
    expect(plan.blocked?.pr.number).toBe(2);
    expect(plan.blocked?.reasons.map((r) => r.message)).toEqual(["Waiting for required check: build"]);
    expect(plan.warnings).toEqual([]);
  });

  it("judges a stack on a release branch by that branch's rules, its bottom as on the trunk", () => {
    const plan = planStackMerge([{ branch: "b1", pr: pr(1, "release/1", [["lint", "failure"]]) }], { required, landsOn: "release/1" });
    expect(plan.blocked?.reasons.map((r) => r.message)).toEqual(["Waiting for required check: build"]);
  });

  it("stops at the first PR that can't go, before any is merged, with every PR's warnings", () => {
    const plan = planStackMerge(
      [
        { branch: "b1", pr: pr(1, "main", [["build", "success"], ["lint", "failure"]]) },
        { branch: "b2", pr: pr(2, "b1", [["build", "failure"]]) },
        { branch: "b3", pr: pr(3, "b2", [["build", "pending"]]) },
      ],
      { required, landsOn: "main" },
    );
    expect(plan.blocked?.pr.number).toBe(2);
    expect(plan.warnings).toEqual(["#1: 1 optional check failing (not required to merge)"]);
  });

  it("judges the bottom as on the branch it lands on (it's moved there before it's merged)", () => {
    // (Its retarget after the PR below merged failed: still based on that branch.)
    const plan = planStackMerge([{ branch: "b2", pr: pr(2, "b1", []) }], { required, landsOn: "main" });
    expect(plan.blocked?.reasons.map((r) => r.message)).toEqual(["Waiting for required check: build"]);
  });

  it("says a required check never ran once, as a blocker, not again as a warning", () => {
    const plan = planStackMerge(
      [
        { branch: "b1", pr: pr(1, "main", [["build", "success"]]) },
        { branch: "b2", pr: pr(2, "b1", []) },
      ],
      { required, landsOn: "main" },
    );
    expect(plan.blocked?.reasons.map((r) => r.message)).toEqual(["Required check not run yet: build (merge from the bottom, one PR at a time)"]);
    expect(plan.warnings).toEqual([]);
  });

  it("doesn't judge an upper PR by GitHub's merge state against the PR below (judged again on the trunk)", () => {
    const plan = planStackMerge(
      [
        { branch: "b1", pr: pr(1, "main", [["build", "success"]]) },
        { branch: "b2", pr: pr(2, "b1", [["build", "success"]], { mergeable_state: "blocked" }) },
      ],
      { required, landsOn: "main" },
    );
    expect(plan.blocked).toBeNull();
    // ...but on the trunk (the bottom) it counts.
    const bottom = planStackMerge([{ branch: "b1", pr: pr(1, "main", [["build", "success"]], { mergeable: false, mergeable_state: "dirty" }) }], { required, landsOn: "main" });
    expect(bottom.blocked?.reasons.map((r) => r.message)).toEqual(["Has merge conflicts"]);
  });

  it("doesn't block a stack on checks not read where the trunk requires none", () => {
    const unread = pr(1, "main", []);
    unread.checks.complete = false;
    const plan = planStackMerge([{ branch: "b1", pr: unread }, { branch: "b2", pr: pr(2, "b1", []) }], { required: new Set(), landsOn: "main" });
    expect(plan.blocked).toBeNull();
    // Unknown rules: blocked.
    expect(planStackMerge([{ branch: "b1", pr: unread }, { branch: "b2", pr: pr(2, "b1", []) }], { required: null, landsOn: "main" }).blocked?.pr.number).toBe(1);
  });

  it("skips a PR merged meanwhile (auto-merge on GitHub) rather than stopping the stack merge", () => {
    expect(readStep(pr(2, "main", [], { merged: true, state: "closed" }))).toBe("merged");
    expect(readStep(pr(2, "main", []))).toBe("open");
    expect(readStep(pr(2, "main", [], { state: "closed" }))).toBe("missing");
    expect(readStep(null)).toBe("missing");
  });

  it("counts every check when the rules are unknown", () => {
    const plan = planStackMerge([{ branch: "b1", pr: pr(1, "main", [["build", "success"], ["lint", "failure"]]) }], { required: null, landsOn: "main" });
    expect(plan.blocked?.reasons.map((r) => r.message)).toEqual(["CI checks failing (1/2 failed)"]);
  });
});

