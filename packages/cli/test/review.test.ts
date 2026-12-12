import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createPile } from "@pile/core";
import { parseGitDiff } from "../src/review/local-data.js";
import { ReviewError, ReviewService } from "../src/review/service.js";
import { startReviewServer } from "../src/review/server.js";
import { fakeGitHub } from "./fake-github.js";
import { createCliRepo } from "./helpers.js";

function webRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "pile-web-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>pile review</title>");
  writeFileSync(join(dir, "app.js"), "console.log('app')");
  return dir;
}

/** Raw HTTP so the Host header can be set freely. */
function get(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: data, headers: res.headers }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("parseGitDiff", () => {
  it("splits files and reads status, renames, binaries and counts", () => {
    const files = parseGitDiff(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 1..2 100644",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,2 @@",
        "-old",
        "+new",
        " same",
        "diff --git a/new.txt b/new.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/new.txt",
        "@@ -0,0 +1 @@",
        "+hello",
        "diff --git a/old name.md b/new name.md",
        "similarity index 90%",
        "rename from old name.md",
        "rename to new name.md",
        "diff --git a/logo.png b/logo.png",
        "Binary files a/logo.png and b/logo.png differ",
        "",
      ].join("\n"),
    );
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions, f.previousPath, f.binary])).toEqual([
      ["src/a.ts", "modified", 1, 1, null, false],
      ["new.txt", "added", 1, 0, null, false],
      ["new name.md", "renamed", 0, 0, "old name.md", false],
      ["logo.png", "modified", 0, 0, null, true],
    ]);
    expect(files[0].patch).toBe("@@ -1,2 +1,2 @@\n-old\n+new\n same");
  });
});

describe("review server", () => {
  const stub = (overrides: Partial<ReviewService> = {}) =>
    ({
      session: async () => ({ repo: null, viewer: null, trunk: "main", currentBranch: "main", github: false, initial: null }),
      inbox: async () => ({ groups: [], fetchedAt: "now" }),
      detail: async () => {
        throw new ReviewError(404, "PR_NOT_FOUND", "Pull request #9 doesn't exist");
      },
      comment: async () => {},
      invalidate: () => {},
      ...overrides,
    }) as unknown as ReviewService;

  it("requires the token for the API and serves the app without it", async () => {
    const server = await startReviewServer({ service: stub(), initial: null, token: "secret", webRoot: webRoot() });
    try {
      expect((await get(server.port, "/api/session")).status).toBe(401);
      expect((await get(server.port, "/api/session", { "x-pile-token": "wrong!" })).status).toBe(401);
      const ok = await get(server.port, "/api/session", { "x-pile-token": "secret" });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toMatchObject({ trunk: "main" });

      const page = await get(server.port, "/");
      expect(page.status).toBe(200);
      expect(page.body).toContain("<title>pile review</title>");
      expect(page.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=secret$/);
    } finally {
      await server.close();
    }
  });

  it("rejects other host names (DNS rebinding)", async () => {
    const server = await startReviewServer({ service: stub(), initial: null, token: "secret", webRoot: webRoot() });
    try {
      expect((await get(server.port, "/", { host: "evil.example:80" })).status).toBe(403);
      expect((await get(server.port, "/api/session", { host: "evil.example", "x-pile-token": "secret" })).status).toBe(403);
      expect((await get(server.port, "/", { host: `localhost:${server.port}` })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("never serves files outside the app directory", async () => {
    const server = await startReviewServer({ service: stub(), initial: null, token: "secret", webRoot: webRoot() });
    try {
      for (const path of ["/../../../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/app.js/../../secret"]) {
        const res = await get(server.port, path);
        expect(res.body).not.toContain("root:");
      }
      expect((await get(server.port, "/app.js")).body).toBe("console.log('app')");
    } finally {
      await server.close();
    }
  });

  it("returns API errors with their status and code", async () => {
    let posted = "";
    const service = stub({ comment: async (_n: number, body: string) => void (posted = body) } as Partial<ReviewService>);
    const server = await startReviewServer({ service, initial: null, token: "secret", webRoot: webRoot() });
    try {
      const missing = await get(server.port, "/api/pr/9", { "x-pile-token": "secret" });
      expect(missing.status).toBe(404);
      expect(JSON.parse(missing.body)).toMatchObject({ code: "PR_NOT_FOUND" });

      const created = await get(server.port, "/api/pr/9/comments", { "x-pile-token": "secret", "content-type": "application/json" }, "POST", JSON.stringify({ body: "LGTM" }));
      expect(created.status).toBe(201);
      expect(posted).toBe("LGTM");
    } finally {
      await server.close();
    }
  });
});

describe("files for highlighting", () => {
  it("reads the base side where the diff was taken from, and refuses one too large", async () => {
    const repo = createCliRepo();
    const at = (ref: string) => execFileSync("git", ["rev-parse", ref], { cwd: repo.dir, encoding: "utf8" }).trim();
    repo.commitFile("a.py", "def f():\n    pass\n", "first");
    execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: repo.dir });
    repo.commitFile("a.py", "def f():\n    return 1\n", "feature");
    const head = at("HEAD");
    execFileSync("git", ["checkout", "-q", "main"], { cwd: repo.dir });
    repo.commitFile("a.py", "# moved on\ndef f():\n    pass\n", "main moves on");
    const service = new ReviewService(await createPile(repo.dir), null);
    // The base's tip has moved on; the merge base is what the diff compares with.
    expect((await service.file(at("main"), "a.py", { maxBytes: 10_000, mergeBaseWith: head })).lines).toEqual(["def f():", "    pass"]);
    await expect(service.file(head, "a.py", { maxBytes: 5 })).rejects.toMatchObject({ status: 413 });
    await expect(service.file(head, "missing.py", { maxBytes: 10_000 })).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a file's blank last line (only the final newline ends a line)", async () => {
    const repo = createCliRepo();
    repo.commitFile("b.txt", "a\nb\n\n", "blank last line");
    const service = new ReviewService(await createPile(repo.dir), null);
    expect((await service.file("HEAD", "b.txt")).lines).toEqual(["a", "b", ""]);
    expect((await service.file("HEAD", "b.txt", { maxBytes: 100 })).lines).toEqual(["a", "b", ""]);
  });
});

describe("local branches without GitHub", () => {
  it("lists tracked branches and shows their diff and commits", async () => {
    const repo = createCliRepo();
    repo.chain(["feature/a", "feature/b"]);
    repo.commitFile("feature_b.txt", "feature/b\nmore\n", "more b");
    const pile = await createPile(repo.dir);
    const service = new ReviewService(pile, null);

    const inbox = await service.inbox();
    const local = inbox.groups.find((g) => g.id === "local")!;
    expect(local.items.map((i) => [i.branch, i.state, i.stack?.index, i.stack?.size])).toEqual([
      ["feature/a", "local", 1, 2],
      ["feature/b", "local", 2, 2],
    ]);

    const detail = await service.detail({ kind: "branch", name: "feature/b" });
    expect(detail).toMatchObject({ state: "local", base: "feature/a", number: null, additions: 2, deletions: 0 });
    expect(detail.files.map((f) => f.path)).toEqual(["feature_b.txt"]);
    expect(detail.timeline.map((t) => t.message)).toEqual(["add feature/b", "more b"]);
    expect(detail.stack.map((s) => [s.branch, s.isCurrent])).toEqual([
      ["feature/a", false],
      ["feature/b", true],
    ]);

    const file = await service.file(detail.headSha, "feature_b.txt");
    expect(file.lines).toEqual(["feature/b", "more"]);

    await expect(service.detail({ kind: "pr", number: 1 })).rejects.toMatchObject({ code: "NO_GITHUB" });
    await expect(service.detail({ kind: "branch", name: "nope" })).rejects.toMatchObject({ code: "BRANCH_NOT_FOUND" });
  });
});

describe("inbox freshness", () => {
  it("keeps serving the full inbox after a change, never falling back to the quick list", async () => {
    const pile = await createPile(createCliRepo().dir);
    const service = new ReviewService(pile, null);
    // Pretend GitHub is configured and count full builds instead of calling it.
    let builds = 0;
    Object.assign(service, {
      octokit: {},
      loadInbox: async (enrich: boolean) => ({ groups: [], fetchedAt: enrich ? `full ${++builds}` : "quick", partial: !enrich }),
    });

    expect(await service.inbox()).toMatchObject({ partial: true }); // nothing built yet
    await (service as unknown as { refreshInbox(): Promise<unknown> }).refreshInbox();
    expect(await service.inbox()).toMatchObject({ partial: false });
    const before = builds;

    service.invalidate({ kind: "pr", number: 1 });
    // Stale, but still the full one while its replacement is built.
    expect(await service.inbox()).toMatchObject({ partial: false });
    // An explicit refresh waits for the new full inbox.
    expect((await service.inbox({ fresh: true })).fetchedAt).toBe(`full ${builds}`);
    expect(builds).toBeGreaterThan(before);
  });
});

describe("notes for the agent", () => {
  it("saves notes on a branch's lines with the code around them, old side included", async () => {
    const repo = createCliRepo();
    repo.commitFile("shared.txt", "the old way\n", "on main");
    repo.chain(["feature"]);
    repo.commitFile("feature.txt", "one\ntwo\nthree\nfour\nfive\n", "five lines");
    repo.commitFile("shared.txt", "the new way\n", "change shared");
    const pile = await createPile(repo.dir);
    const service = new ReviewService(pile, null);
    const ref = { kind: "branch" as const, name: "feature" };

    const note = await service.addNote({ ref, path: "feature.txt", line: 3, side: "RIGHT", body: "Why three?" });
    expect(note).toMatchObject({ branch: "feature", pr: null, path: "feature.txt", line: 3, side: "RIGHT", codeStart: 1, code: ["one", "two", "three", "four", "five"] });
    const general = await service.addNote({ ref, body: "Add a test." });
    expect(general).toMatchObject({ path: null, line: null, side: null, code: [] });
    // The old side reads the file as it was before the branch's change.
    const old = await service.addNote({ ref, path: "shared.txt", line: 1, side: "LEFT", body: "This was better." });
    expect(old.code).toEqual(["the old way"]);

    expect(service.notes("feature").map((n) => n.body)).toEqual(["Why three?", "Add a test.", "This was better."]);
    expect(service.updateNote(note.id, { done: true }).done).toBe(true);
    // Following up on a resolved note reopens it.
    expect(service.replyToNote(note.id, "Three is a magic number; name it.")).toMatchObject({ done: false, replies: [{ author: "reviewer" }] });
    expect(() => service.replyToNote(note.id, " ")).toThrow(expect.objectContaining({ code: "EMPTY_REPLY" }));
    service.removeNote(general.id);
    expect(service.notes("feature")).toHaveLength(2);
    await expect(service.addNote({ ref, body: "  " })).rejects.toMatchObject({ code: "EMPTY_NOTE" });
    expect(() => service.removeNote("ffffff")).toThrow(expect.objectContaining({ code: "NOTE_NOT_FOUND" }));
  });
});

describe("detail cache", () => {
  it("never lets a refresh that started before a change overwrite what came after", async () => {
    const pile = await createPile(createCliRepo().dir);
    const service = new ReviewService(pile, null);
    let slow: (value: unknown) => void = () => {};
    const answers: Array<() => Promise<unknown>> = [
      async () => ({ v: "first" }),
      () => new Promise((resolve) => (slow = resolve)), // a background refresh, still in flight
      async () => ({ v: "after the review" }),
    ];
    Object.assign(service, { octokit: {}, repo: { owner: "o", repo: "r" }, prDetail: () => answers.shift()!() });
    const ref = { kind: "pr" as const, number: 1 };
    const memo = (service as unknown as { memo: Map<string, { at: number }> }).memo;

    expect(await service.detail(ref)).toEqual({ v: "first" });
    memo.get("pr/1")!.at -= 20_000; // stale: served while a refresh runs, and says so
    expect(await service.detail(ref)).toEqual({ v: "first", refreshing: true });
    // Asked again while that refresh runs: the same answer, no second refresh.
    expect(await service.detail(ref)).toEqual({ v: "first", refreshing: true });
    service.invalidate(ref); // a review was posted
    expect(await service.detail(ref)).toEqual({ v: "after the review" });
    slow({ v: "before the review" });
    await new Promise((r) => setTimeout(r, 10));
    expect(await service.detail(ref)).toEqual({ v: "after the review" });
  });
});


describe("refreshing in the background", () => {
  const stub = async (answers: Array<() => Promise<unknown>>) => {
    const service = new ReviewService(await createPile(createCliRepo().dir), null);
    Object.assign(service, { octokit: {}, repo: { owner: "o", repo: "r" }, prDetail: () => answers.shift()!() });
    return { service, memo: (service as unknown as { memo: Map<string, { at: number }> }).memo };
  };

  it("stops saying 'refreshing' and asking GitHub again for a while after a refresh fails", async () => {
    let calls = 0;
    const { service, memo } = await stub([
      async () => ({ v: "first" }),
      async () => {
        calls++;
        throw new Error("rate limited");
      },
      async () => ({ v: "too soon" }),
    ]);
    const ref = { kind: "pr" as const, number: 1 };
    await service.detail(ref);
    memo.get("pr/1")!.at -= 20_000;
    expect(await service.detail(ref)).toEqual({ v: "first", refreshing: true });
    await new Promise((r) => setTimeout(r, 10));
    // The refresh failed: the cached answer stands, unflagged, and GitHub isn't asked again.
    expect(await service.detail(ref)).toEqual({ v: "first" });
    expect(calls).toBe(1);
  });

  it("answers a fresh inbox with the full build, not the quick list, before there is one", async () => {
    const service = new ReviewService(await createPile(createCliRepo().dir), null);
    const builds: Array<(v: unknown) => void> = [];
    Object.assign(service, { loadInbox: () => new Promise((resolve) => builds.push(resolve)) });
    const fresh = service.inbox({ fresh: true });
    builds[0]({ name: "full", groups: [] });
    expect(await fresh).toEqual({ name: "full", groups: [] });
  });

  it("shares a read that's still on its way instead of starting another", async () => {
    let loads = 0;
    let land!: (v: unknown) => void;
    const { service, memo } = await stub([
      () => {
        loads++;
        return new Promise((r) => (land = r));
      },
      async () => {
        loads++;
        return { v: "second" };
      },
    ]);
    const ref = { kind: "pr" as const, number: 1 };
    const first = service.detail(ref);
    memo.get("pr/1")!.at -= 20_000; // slower than the fresh window
    const second = service.detail(ref);
    land({ v: "first" });
    expect([await first, await second]).toEqual([{ v: "first" }, { v: "first" }]);
    expect(loads).toBe(1);
  });

  it("replaces a read that hangs once it's past the stale window", async () => {
    let loads = 0;
    const { service, memo } = await stub([
      () => {
        loads++;
        return new Promise(() => {}); // never answers
      },
      async () => {
        loads++;
        return { v: "second" };
      },
    ]);
    const ref = { kind: "pr" as const, number: 1 };
    void service.detail(ref);
    memo.get("pr/1")!.at -= 6 * 60_000; // older than the 5 minute stale window
    expect(await service.detail(ref)).toEqual({ v: "second" });
    expect(loads).toBe(2);
  });

  it("replaces a page read that has hung past a minute with a blocking one", async () => {
    let loads = 0;
    const { service, memo } = await stub([
      () => {
        loads++;
        return new Promise(() => {});
      },
      async () => {
        loads++;
        return { v: "second" };
      },
    ]);
    const ref = { kind: "pr" as const, number: 1 };
    void service.detail(ref);
    memo.get("pr/1")!.at -= 90_000; // past a minute, well within the 5 minute stale window
    expect(await service.detail(ref)).toEqual({ v: "second" });
    expect(loads).toBe(2);
  });

  it("never flags branch pages (they're re-read every few seconds anyway)", async () => {
    const service = new ReviewService(await createPile(createCliRepo().dir), null);
    let n = 0;
    Object.assign(service, { branchDetail: async () => ({ v: ++n }) });
    const memo = (service as unknown as { memo: Map<string, { at: number }> }).memo;
    const ref = { kind: "branch" as const, name: "x" };
    await service.detail(ref);
    memo.get("branch/x")!.at -= 10_000;
    expect(await service.detail(ref)).toEqual({ v: 1 });
  });

  it("answers a fresh inbox with a build that started after the latest change", async () => {
    const service = new ReviewService(await createPile(createCliRepo().dir), null);
    const builds: Array<(v: unknown) => void> = [];
    Object.assign(service, { loadInbox: () => new Promise((resolve) => builds.push(resolve)) });
    const memo = (service as unknown as { memo: Map<string, { at: number }> }).memo;
    const first = service.inbox(); // starts the full build (0) and a quick one (1)
    const inbox = (name: string) => ({ name, groups: [] });
    builds[1](inbox("quick"));
    await first;
    builds[0](inbox("A"));
    await new Promise((r) => setTimeout(r, 0));
    memo.get("inbox")!.at -= 60_000;
    await service.inbox(); // stale: rebuild B starts
    service.invalidate({ kind: "pr", number: 1 }); // a change while B is being built
    const fresh = service.inbox({ fresh: true });
    builds[2](inbox("B (from before the change)"));
    while (builds.length < 4) await new Promise((r) => setTimeout(r, 1));
    builds[3](inbox("C"));
    expect(await fresh).toEqual(inbox("C"));
  });
});

describe("inbox membership", () => {
  const groups = async (opts: Parameters<typeof fakeGitHub>[0]) => {
    const fake = fakeGitHub(opts);
    // A PR whose review is requested only from a team you're on.
    fake.prs[4].requested = [];
    fake.prs[4].teams = ["web"];
    fake.prs[4].author = "dev9";
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const inbox = await service.inbox({ fresh: true });
    return { inbox, service, ids: (id: string) => inbox.groups.find((g) => g.id === id)!.items.map((i) => (i.ref as { number: number }).number) };
  };

  it("counts review requests to your teams as waiting for you (GraphQL and REST)", async () => {
    for (const graphql of [true, false]) {
      const { ids } = await groups({ prs: 12, teams: ["web"], graphql });
      expect(ids("needs_review"), `graphql=${graphql}`).toContain(5);
    }
  });

  it("falls back to the PR list when GitHub search returns nothing for a busy repo", async () => {
    const { ids, service } = await groups({ prs: 12, teams: ["web"], searchBroken: true });
    expect(ids("mine").length).toBeGreaterThan(0);
    expect(ids("needs_review")).toContain(5);
    expect(service.usage()!.mode).toMatch(/PR list/);
  });
});

describe("PR pages over GraphQL", () => {
  it("find the whole stack, including others' PRs outside your inbox", async () => {
    // #1 is yours; #2 and #3 (built on it) are by others and don't ask for your review.
    const fake = fakeGitHub({ prs: 12 });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const stackOf = async (number: number) =>
      (await service.detail({ kind: "pr", number })).stack.map((e) => (e.ref as { number: number }).number);
    expect(await stackOf(1)).toEqual([1, 2, 3]);
    expect(await stackOf(3)).toEqual([1, 2, 3]);
  });

  it("won't offer to merge a PR that still needs an approving review", async () => {
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[3].reviewRequired = true;
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const detail = await service.detail({ kind: "pr", number: 4 });
    expect(detail.merge!.single.blockers).toContain("Needs an approving review");
  });

  it("say approved when GitHub does, even while another reviewer is still asked", async () => {
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[0].requested = ["dev7"];
    fake.prs[0].decision = "APPROVED";
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    expect((await service.detail({ kind: "pr", number: 1 })).reviewDecision).toBe("approved");
  });

  it("won't merge a stack whose upper PRs lack the approval the trunk requires", async () => {
    // #1 is into main and approved (main requires a review); #2 sits on #1, where GitHub
    // asks for nothing, but merging the stack lands it on main too.
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[0].decision = "APPROVED";
    fake.prs[1].requested = ["me"];
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const detail = await service.detail({ kind: "pr", number: 2 });
    expect(detail.merge!.stack!.blockers).toContain("#2: Needs an approving review");
  });

  it("show every entry of a GitHub stack the same on each of its pages, inbox or not", async () => {
    // GitHub stack 1 → 2 → 3: #1 is yours; #2 and #3 are others', not asking for your
    // review (#3 already approved), so the inbox doesn't have them.
    const fake = fakeGitHub({ prs: 12, nativeStacks: [[1, 2, 3]] });
    fake.prs[2].decision = "APPROVED";
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const entry = async (page: number, number: number) => (await service.detail({ kind: "pr", number: page })).stack.find((e) => (e.ref as { number: number }).number === number)!;
    const fromBottom = await entry(1, 3);
    expect(fromBottom.reviewDecision).toBe("approved");
    expect(fromBottom.checks).not.toBeNull();
    const own = await entry(3, 3);
    expect([own.reviewDecision, own.checks?.state]).toEqual([fromBottom.reviewDecision, fromBottom.checks?.state]);
    expect((await service.detail({ kind: "pr", number: 1 })).nativeStack).toBe(100);
  });
});


describe("status after a change", () => {
  // A stack of three drafts, all yours: #1 ← #2 ← #3.
  const setup = async () => {
    const fake = fakeGitHub({ prs: 12 });
    for (const p of fake.prs.slice(0, 3)) Object.assign(p, { author: "me", draft: true });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const entryState = async (page: number, number: number) =>
      (await service.detail({ kind: "pr", number: page })).stack.find((e) => (e.ref as { number: number }).number === number)?.state;
    const inboxState = async (number: number) =>
      (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === number)?.state;
    return { fake, service, entryState, inboxState };
  };

  it("shows a PR marked ready on every page of its stack at once, even while GitHub search lags", async () => {
    const { fake, service, entryState, inboxState } = await setup();
    // Every page and the inbox were seen (and cached) while all three were drafts.
    for (const n of [1, 2, 3]) expect(await entryState(n, 1)).toBe("draft");
    expect(await inboxState(1)).toBe("draft");
    fake.freezeSearch();

    expect((await service.update(1, { draft: false })).state).toBe("open");
    // The neighbours' pages, asked without `fresh` (as a prefetch does), and the inbox.
    expect(await entryState(2, 1)).toBe("open");
    expect(await entryState(3, 1)).toBe("open");
    expect(await inboxState(1)).toBe("open");
    // And it doesn't regress on a later refresh while search still has the old answer.
    service.invalidate({ kind: "pr", number: 2 });
    expect(await entryState(2, 1)).toBe("open");
  });

  it("shows the newest state seen anywhere: someone changed it again right after", async () => {
    // Our mutation says ready; then someone turns it back into a draft. The PR page reads
    // that newer state, and the lagging search rows on other pages follow it. (A
    // model of these orderings: docs/models/write_overlay.qnt.)
    const { fake, service, entryState } = await setup();
    await entryState(2, 1);
    fake.freezeSearch();
    const ready = fake.github.prs.markReadyForReview.bind(fake.github.prs);
    fake.github.prs.markReadyForReview = async (n: number) => {
      const answer = await ready(n);
      await fake.setDraft(n, true);
      return answer;
    };
    expect((await service.update(1, { draft: false })).state).toBe("draft");
    expect(await entryState(2, 1)).toBe("draft");
  });

  it("keeps a PR marked ready on its own page while reads by number still lag", async () => {
    const { fake, service } = await setup();
    await service.detail({ kind: "pr", number: 1 });
    fake.freezeSearch({ reads: true });
    const detail = await service.update(1, { draft: false });
    expect(detail.state).toBe("open");
    // The merge panel agrees with the state: no draft blocker from the lagging read.
    expect(detail.merge!.single.blockers).not.toContain("PR is still a draft");
    service.invalidate({ kind: "pr", number: 1 });
    expect((await service.detail({ kind: "pr", number: 1 })).state).toBe("open");
  });

  it("corrects a GitHub stack's listing, which has no update time, right after a change", async () => {
    const fake = fakeGitHub({ prs: 12, nativeStacks: [[1, 2, 3]] });
    for (const p of fake.prs.slice(0, 3)) Object.assign(p, { author: "me", draft: true });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const entry = async (page: number) => (await service.detail({ kind: "pr", number: page })).stack.find((e) => (e.ref as { number: number }).number === 1)!;
    expect((await entry(2)).state).toBe("draft");
    fake.freezeSearch({ reads: true });
    await service.update(1, { draft: false });
    const after = await entry(2);
    expect(after.state).toBe("open");
    expect(after.blockers ?? []).not.toContain("PR is still a draft");
  });

  it("corrects search results too", async () => {
    const { fake, service } = await setup();
    fake.freezeSearch();
    await service.update(1, { draft: false });
    expect((await service.search("#1")).find((i) => i.ref.kind === "pr" && i.ref.number === 1)?.state).toBe("open");
  });

  it("records a draft change that went through even when another part of the edit was refused", async () => {
    const { fake, service, entryState } = await setup();
    await entryState(2, 1);
    fake.freezeSearch();
    fake.github.client.api.issues.setLabels = (async () => {
      throw Object.assign(new Error("Validation Failed"), { status: 422 });
    }) as never;
    await expect(service.update(1, { draft: false, labels: ["x"] })).rejects.toThrow();
    expect(await entryState(2, 1)).toBe("open");
  });

  it("runs one PR's draft changes in the order they were asked for", async () => {
    const { fake, service } = await setup();
    const ready = fake.github.prs.markReadyForReview.bind(fake.github.prs);
    // Ready is slow; Draft, asked right after, must not overtake it.
    fake.github.prs.markReadyForReview = async (n: number) => {
      await new Promise((r) => setTimeout(r, 40));
      return ready(n);
    };
    await Promise.all([service.update(1, { draft: false }), service.update(1, { draft: true })]);
    expect(fake.prs[0].draft).toBe(true);
    expect((await service.detail({ kind: "pr", number: 1 })).state).toBe("draft");
  });

  it("records draft answers in the order they ran, even when another part of an edit is slow", async () => {
    const { fake, service, entryState } = await setup();
    await entryState(2, 1);
    fake.freezeSearch();
    fake.github.client.api.issues.setLabels = (async () => new Promise((r) => setTimeout(r, 60))) as never;
    // Both changes land within the same second, as two quick clicks do on GitHub.
    const second = "2026-12-01T12:00:05Z";
    for (const name of ["markReadyForReview", "convertToDraft"] as const) {
      const real = fake.github.prs[name].bind(fake.github.prs);
      fake.github.prs[name] = async (n: number) => {
        const answer = await real(n);
        fake.prs[n - 1].updatedAt = second;
        return { ...answer, updatedAt: second };
      };
    }
    // Ready + a slow label, then straight back to draft.
    await Promise.all([service.update(1, { draft: false, labels: ["x"] }), service.update(1, { draft: true })]);
    expect(fake.prs[0].draft).toBe(true);
    expect(await entryState(2, 1)).toBe("draft");
  });

  it("leaves merged PRs out when looking stack PRs up by number", async () => {
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[4].merged = true;
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const found = await (service as unknown as { openPRsByNumber: (n: number[]) => Promise<Array<{ number: number }>> }).openPRsByNumber([4, 5]);
    expect(found.map((p) => p.number)).toEqual([4]);
  });

  it("reads the stack's neighbours again on an explicit refresh", async () => {
    const { fake, service, entryState } = await setup();
    expect(await entryState(2, 1)).toBe("draft");
    // #1 marked ready on github.com: the page alone, re-read, still has its cached list.
    await fake.setDraft(1, false);
    service.reread({ kind: "pr", number: 2 });
    service.refreshAll();
    expect(await entryState(2, 1)).toBe("open");
  });

  it("serves a cached inbox as things are now (a merged PR drops out)", async () => {
    const { service } = await setup();
    await service.inbox();
    await service.inbox({ fresh: true });
    (service as unknown as { writes: { merged(n: number): void } }).writes.merged(1);
    const numbers = (await service.inbox()).groups.flatMap((g) => g.items).map((i) => (i.ref.kind === "pr" ? i.ref.number : 0));
    expect(numbers).not.toContain(1);
  });

  it("re-reads one page without the cost of a change (inbox and PR list stay)", async () => {
    const { service } = await setup();
    await service.detail({ kind: "pr", number: 2 });
    const before = (service as unknown as { inboxVersion: number }).inboxVersion;
    service.reread({ kind: "pr", number: 2 });
    expect((service as unknown as { inboxVersion: number }).inboxVersion).toBe(before);
  });

  it("still shows changes made elsewhere after its own", async () => {
    const { fake, service, entryState } = await setup();
    await entryState(2, 1);
    await service.update(1, { draft: false });
    // Someone turns #1 back into a draft on github.com; search catches up.
    await fake.setDraft(1, true);
    fake.catchUp();
    service.invalidate({ kind: "pr", number: 2 });
    expect(await entryState(2, 1)).toBe("draft");
  });
});

describe("required checks (as GitHub merges)", () => {
  const withChecks = (fake: ReturnType<typeof fakeGitHub>, number: number, checks: Array<[string, string | null]>) => {
    fake.prs[number - 1].checks = checks.map(([name, conclusion]) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion }));
  };
  const page = async (fake: ReturnType<typeof fakeGitHub>, number: number) =>
    new ReviewService(await createPile(createCliRepo().dir), fake.github).detail({ kind: "pr", number });

  it("lets a PR merge with only optional checks failing, and says so", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build", "test"] });
    withChecks(fake, 1, [["build", "success"], ["test", "success"], ["lint", "failure"]]);
    const detail = await page(fake, 1);
    expect(detail.merge!.single.blockers).toEqual([]);
    expect(detail.merge!.single.warnings).toEqual(["1 optional check failing (not required to merge)"]);
    expect(detail.checks.filter((c) => c.required).map((c) => c.name)).toEqual(["build", "test"]);
  });

  it("blocks on a required check failing, or not reported yet", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build", "test", "e2e"] });
    withChecks(fake, 1, [["build", "success"], ["test", "failure"]]);
    expect((await page(fake, 1)).merge!.single.blockers).toEqual(["Required check failing: test"]);
    withChecks(fake, 1, [["build", "success"], ["test", "success"]]);
    expect((await page(fake, 1)).merge!.single.blockers).toEqual(["Waiting for required check: e2e"]);
  });

  it("judges each PR of a stack by the trunk's required checks", async () => {
    // #2 sits on #1; #1's only failure is an optional check. Before, the stack was blocked.
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
    withChecks(fake, 2, [["build", "success"]]);
    for (const p of fake.prs.slice(0, 2)) p.author = "me";
    const detail = await page(fake, 2);
    expect(detail.merge!.stack!.blockers).toEqual([]);
    expect(detail.merge!.stack!.warnings).toEqual(["#1: 1 optional check failing (not required to merge)"]);
  });

  it("marks inbox rows whose failures aren't required (GitHub's merge state for PRs on the trunk)", async () => {
    const row = async (required: string[] | null, blocked = false) => {
      const fake = fakeGitHub({ prs: 12, required });
      withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
      fake.prs[0].reviewRequired = blocked;
      const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
      await service.inbox();
      return (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!.checks;
    };
    expect((await row(["build"]))?.required).toEqual({ failing: [], waiting: [] });
    // Rules that can't be read: GitHub's UNSTABLE could be any failing check, so every
    // check counts (as on the PR page).
    expect((await row(null))?.required).toBeUndefined();
    // BLOCKED (here: needs a review) can't say which checks block: they're read by name,
    // as on the PR page, so the optional failure isn't shown as failing.
    expect((await row(["build"], true))?.required).toMatchObject({ failing: [], waiting: [], optionalFailing: 1 });
  });

  it("doesn't block a stacked PR on required checks its CI never ran off the trunk", async () => {
    // #2 sits on #1 (not the trunk): CI that runs only for PRs into main never reported.
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, [["build", "success"]]);
    withChecks(fake, 2, []);
    for (const p of fake.prs.slice(0, 2)) p.author = "me";
    const detail = await page(fake, 2);
    // Not blocked as a PR (its CI runs once it's on the trunk)...
    expect(detail.merge!.single.blockers).toEqual([]);
    expect(detail.merge!.stack!.warnings.join(" ")).toContain("not run yet");
    // ...but merged one by one, GitHub would refuse it right after moving it: say so.
    expect(detail.merge!.stack!.blockers).toEqual(["#2: Required check not run yet: build (merge from the bottom, one PR at a time)"]);
  });

  it("reads check names right when GitHub answers 'not modified' (a cached, paginated list)", async () => {
    // #2 sits on #1, so #1's checks are read by name for the stack, twice: the second
    // time GitHub answers 304 and the cached list is used.
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
    withChecks(fake, 2, [["build", "success"]]);
    for (const p of fake.prs.slice(0, 2)) p.author = "me";
    const pile = await createPile(createCliRepo().dir);
    expect((await new ReviewService(pile, fake.github).detail({ kind: "pr", number: 2 })).merge!.stack!.blockers).toEqual([]);
    // (A new service: nothing remembered but the ETags, as after a restart.)
    expect((await new ReviewService(pile, fake.github).detail({ kind: "pr", number: 2 })).merge!.stack!.blockers).toEqual([]);
  });

  it("shows an inbox row waiting on a required check that hasn't started, as its page does", async () => {
    // build passed; e2e (required) never started: nothing failing or running, yet blocked.
    const fake = fakeGitHub({ prs: 12, required: ["build", "e2e"] });
    withChecks(fake, 1, [["build", "success"]]);
    fake.prs[0].reviewRequired = true; // GitHub: BLOCKED
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    expect(row.checks?.required?.waiting).toEqual(["e2e"]);
  });

  it("doesn't take a checks read that failed for 'none reported' on the page", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"], graphql: false }); // (checks over REST)
    withChecks(fake, 1, [["build", "success"]]);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100);
    const detail = await page(fake, 1);
    fake.recover();
    expect(detail.merge!.single.blockers.join(" ")).not.toMatch(/required check/i);
  });

  it("takes no access to check runs (403) as none to read, not a failed read", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"], graphql: false });
    withChecks(fake, 1, [["build", "success"]]);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 100);
    const detail = await page(fake, 1);
    fake.recover();
    // Judged by the rules (complete): the required check isn't there, so it's waited for.
    expect(detail.merge!.single.blockers.join(" ")).toMatch(/required check/i);
  });

  it("blocks a stack merge when an entry's checks couldn't all be read", async () => {
    // #2 sits on #1 (pile's own stack); #1's check runs can't be read.
    const fake = fakeGitHub({ prs: 3, required: ["build"], graphql: false });
    withChecks(fake, 1, [["build", "success"]]);
    withChecks(fake, 2, [["build", "success"]]);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100);
    const detail = await page(fake, 2);
    fake.recover();
    expect(detail.merge!.stack?.blockers.join(" ")).toMatch(/couldn't read every check/i);
  });

  it("doesn't take a checks read that failed for 'none reported' in the inbox", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build", "e2e"] });
    withChecks(fake, 1, [["build", "success"], ["e2e", "success"]]);
    fake.prs[0].reviewRequired = true; // GitHub: BLOCKED, so read by name
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    expect(row.checks?.required?.waiting ?? []).toEqual([]);
    fake.recover();
  });

  it("counts every check when the required ones can't be read", async () => {
    const fake = fakeGitHub({ prs: 12, required: null });
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
    expect((await page(fake, 1)).merge!.single.blockers).toEqual(["CI checks failing (1/2 failed)"]);
  });

  it("counts every check on a trunk that requires none (red CI isn't merged just because nothing forbids it)", async () => {
    const fake = fakeGitHub({ prs: 12 });
    withChecks(fake, 1, [["lint", "failure"]]);
    const detail = await page(fake, 1);
    expect(detail.merge!.single.blockers).toEqual(["CI checks failing (1/1 failed)"]);
    expect(detail.merge!.single.warnings).toEqual([]);
  });

  it("tries the rules again after a read that may pass (an outage), rather than keeping 'unknown'", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    fake.failOnce("/repos/o/r/branches/main", 502, 100); // past any retries
    // Judged without the rules (unknown: every check counts)...
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.single.blockers).toEqual(["CI checks failing (1/2 failed)"]);
    // ...but not kept: once GitHub answers again, a read after the back-off has them.
    fake.recover();
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 31_000);
    try {
      service.reread({ kind: "pr", number: 1 });
      expect((await service.detail({ kind: "pr", number: 1 })).merge!.single.blockers).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});
