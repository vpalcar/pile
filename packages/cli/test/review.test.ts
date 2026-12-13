import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createPile, formatNotes } from "@pile/core";
import { parseGitDiff } from "../src/review/local-data.js";
import { ReviewError, ReviewService } from "../src/review/service.js";
import { SEARCH_LAG_MS, READ_LAG_MS } from "../src/review/writes.js";
import { startReviewServer } from "../src/review/server.js";
import { fakeGitHub } from "./fake-github.js";
import { createCliRepo } from "./helpers.js";

function webRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "pile-web-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><html lang=\"en\"><title>pile review</title>");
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

  it("writes the inbox variant flag into the page, only when it's a plain name", async () => {
    const page = async (inboxVariant: string | undefined) => {
      const server = await startReviewServer({ service: stub(), initial: null, token: "secret", webRoot: webRoot(), inboxVariant });
      try {
        return (await get(server.port, "/")).body;
      } finally {
        await server.close();
      }
    };
    expect(await page("table")).toContain('<html data-inbox-variant="table"');
    expect(await page('"><script>')).not.toContain("data-inbox-variant");
    expect(await page("")).not.toContain("data-inbox-variant");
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
    // With its blob, which the page checks against the diff's file.sha.
    expect((await service.file(head, "a.py", { maxBytes: 10_000 })).blob).toBe(at(`${head}:a.py`));
    expect((await service.file(head, "a.py")).blob).toBe(at(`${head}:a.py`));
    // (Nor is a directory a file to show as context.)
    await expect(service.file(head, ".")).rejects.toMatchObject({ status: 404 });
    // (A directory there is no file to highlight.)
    execFileSync("git", ["checkout", "-q", "feature"], { cwd: repo.dir });
    execFileSync("mkdir", ["-p", "dir"], { cwd: repo.dir });
    repo.commitFile("dir/x.py", "x = 1\n", "a directory");
    await expect(service.file(at("HEAD"), "dir", { maxBytes: 10_000 })).rejects.toMatchObject({ status: 404 });
    // (Nor "dir/" or ".", which ls-tree would answer with what's inside.)
    for (const path of ["dir/", ".", "dir"]) {
      await expect(service.file(at("HEAD"), path, { maxBytes: 10_000 })).rejects.toMatchObject({ status: 404 });
      await expect(service.file(at("HEAD"), path)).rejects.toMatchObject({ status: 404 });
    }
    expect((await service.file(at("HEAD"), "dir/x.py")).lines).toEqual(["x = 1"]);
    // (Whatever the shell's pathspec settings: the path is part of a revision, not a pathspec.)
    for (const variable of ["GIT_LITERAL_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_GLOB_PATHSPECS"]) {
      process.env[variable] = "1";
      try {
        expect((await service.file(at("HEAD"), "dir/x.py", { maxBytes: 10_000 })).lines).toEqual(["x = 1"]);
      } finally {
        delete process.env[variable];
      }
    }
  });

  it("reads a file at a commit that isn't local from GitHub, with its blob", async () => {
    const fake = fakeGitHub({ prs: 1 });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const read = await service.file("c".repeat(40), "remote.py");
    expect(read.lines).toEqual(["def f():", "    return 1"]);
    expect(read.blob).toBe("b".repeat(40));
  });

  it("doesn't take a directory or a missing path on GitHub for a file", async () => {
    const fake = fakeGitHub({ prs: 1 });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await expect(service.file("c".repeat(40), "remote-dir")).rejects.toMatchObject({ status: 404 });
    await expect(service.file("c".repeat(40), "missing.py")).rejects.toMatchObject({ status: 404 });
    // (A symlink comes back as its target: not the file the diff is of.)
    await expect(service.file("c".repeat(40), "remote-link")).rejects.toMatchObject({ status: 404 });
  });

  it("reads one file in a partial clone without fetching the rest of its directory", async () => {
    const repo = createCliRepo();
    execFileSync("mkdir", ["-p", "dir"], { cwd: repo.dir });
    for (let i = 0; i < 5; i++) repo.commitFile(`dir/f${i}.py`, `x = ${i}\n`, `f${i}`);
    execFileSync("git", ["config", "uploadpack.allowFilter", "true"], { cwd: repo.dir });
    const clone = createCliRepo().dir;
    execFileSync("rm", ["-rf", clone]);
    execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", `file://${repo.dir}`, clone]);
    const missing = () => execFileSync("git", ["rev-list", "--objects", "--missing=print", "HEAD"], { cwd: clone, encoding: "utf8" }).split("\n").filter((l) => l.startsWith("?")).length;
    const before = missing();
    const service = new ReviewService(await createPile(clone), null);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: clone, encoding: "utf8" }).trim();
    expect((await service.file(head, "dir/f2.py", { maxBytes: 10_000 })).lines).toEqual(["x = 2"]);
    expect((await service.file(head, "dir/f3.py")).lines).toEqual(["x = 3"]);
    // (Those two fetched, not the directory's other files.)
    expect(before - missing()).toBe(2);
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

describe("a note on old code of a PR whose base moved on", () => {
  // main: lines 1-12; the PR drops line 5; then main gets 3 lines on top. GitHub's base
  // sha is main's tip, but the diff (and its line numbers) start at the merge base.
  const setup = async () => {
    const repo = createCliRepo();
    const lines = Array.from({ length: 12 }, (_, i) => `legacy line ${i + 1}`);
    repo.commitFile("legacy.txt", `${lines.join("\n")}\n`, "legacy");
    repo.commitFile("old-name.txt", "a\nb\nc\n", "to be renamed");
    const mergeBase = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "-b", "feature");
    repo.commitFile("legacy.txt", `${lines.filter((_, i) => i !== 4).join("\n")}\n`, "drop line 5");
    repo.git("mv", "old-name.txt", "new-name.txt");
    repo.git("commit", "-q", "-m", "rename");
    const headSha = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "main");
    repo.commitFile("legacy.txt", `moved A\nmoved B\nmoved C\n${lines.join("\n")}\n`, "main moves on");
    const baseSha = repo.git("rev-parse", "HEAD");
    const service = new ReviewService(await createPile(repo.dir), null);
    const detail = (head: string) =>
      vi.spyOn(service, "detail").mockResolvedValue({
        number: 7,
        branch: "feature",
        headSha: head,
        baseSha,
        files: [{ path: "new-name.txt", previousPath: "old-name.txt", status: "renamed" }],
      } as unknown as Awaited<ReturnType<ReviewService["detail"]>>);
    return { service, mergeBase, headSha, baseSha, detail };
  };
  const ref = { kind: "pr" as const, number: 7 };

  it("quotes the merge base, as the diff shows it, not the base's tip", async () => {
    const { service, headSha, detail } = await setup();
    detail(headSha);
    const note = await service.addNote({ ref, path: "legacy.txt", line: 5, side: "LEFT", body: "Why drop it?" });
    expect(note).toMatchObject({ codeStart: 3, code: ["legacy line 3", "legacy line 4", "legacy line 5", "legacy line 6", "legacy line 7"] });
    // A renamed file's old side is under its old name.
    const renamed = await service.addNote({ ref, path: "new-name.txt", line: 2, side: "LEFT", body: "Keep the name" });
    expect(renamed).toMatchObject({ path: "new-name.txt", oldPath: "old-name.txt", code: ["a", "b", "c"] });
    expect(formatNotes([renamed])).toContain("old-name.txt (now new-name.txt), line 2 of the old version");
  });

  it("asks GitHub's compare (a read) for the merge base when the head isn't here, and quotes nothing if that fails", async () => {
    const { service, mergeBase, detail } = await setup();
    detail("f".repeat(40));
    const compare = vi.fn().mockResolvedValue({ data: { merge_base_commit: { sha: mergeBase } } });
    Object.assign(service as unknown as Record<string, unknown>, { octokit: { repos: { compareCommitsWithBasehead: compare } }, repo: { owner: "o", repo: "r" } });
    const note = await service.addNote({ ref, path: "legacy.txt", line: 5, side: "LEFT", body: "Why drop it?" });
    expect(note.code[2]).toBe("legacy line 5");
    expect(compare).toHaveBeenCalledWith(expect.objectContaining({ basehead: expect.stringMatching(/\.\.\.f{40}$/) }));
    compare.mockRejectedValue(new Error("offline"));
    expect(await service.addNote({ ref, path: "legacy.txt", line: 5, side: "LEFT", body: "Again" })).toMatchObject({ code: [], codeStart: null });
  });
});

describe("notes about the whole PR", () => {
  it("edits a note's text and refuses to empty it", async () => {
    const repo = createCliRepo();
    repo.chain(["feature"]);
    repo.commitFile("feature.txt", "one\n", "one line");
    const service = new ReviewService(await createPile(repo.dir), null);
    const ref = { kind: "branch" as const, name: "feature" };
    const note = await service.addNote({ ref, body: "Cover the empty case." });
    expect(note).toMatchObject({ path: null, line: null, side: null });
    expect(service.updateNote(note.id, { body: "  Cover the empty and the huge case.  " })).toMatchObject({ body: "Cover the empty and the huge case.", done: false });
    expect(() => service.updateNote(note.id, { body: "  " })).toThrow(expect.objectContaining({ code: "EMPTY_NOTE", status: 400 }));
    expect(service.notes("feature")[0].body).toBe("Cover the empty and the huge case.");
    // Rewording a note the agent finished asks for more work, as a reply does.
    service.updateNote(note.id, { done: true });
    // (Saving the same text again doesn't.)
    expect(service.updateNote(note.id, { body: " Cover the empty and the huge case. " }).done).toBe(true);
    expect(service.updateNote(note.id, { body: "Cover the empty case again." }).done).toBe(false);
    // A busy notes file is "try again", not "no such note".
    writeFileSync(join(repo.dir, ".pile", "notes.lock"), `elsewhere ${process.pid} busy`);
    // …answered at once: the server doesn't hold every other request while it waits.
    const started = Date.now();
    expect(() => service.removeNote(note.id)).toThrow(expect.objectContaining({ code: "NOTES_BUSY", status: 503 }));
    expect(Date.now() - started).toBeLessThan(1_500);
  }, 20_000);

  it("creates, edits and deletes one over HTTP with path null", async () => {
    const repo = createCliRepo();
    repo.chain(["feature"]);
    repo.commitFile("feature.txt", "one\n", "one line");
    const service = new ReviewService(await createPile(repo.dir), null);
    const server = await startReviewServer({ service, initial: null, token: "secret", webRoot: webRoot() });
    const call = (path: string, method: string, body?: unknown) =>
      get(server.port, `/api${path}`, { "x-pile-token": "secret", "content-type": "application/json" }, method, body === undefined ? undefined : JSON.stringify(body));
    try {
      const created = await call("/notes", "POST", { ref: { kind: "branch", name: "feature" }, path: null, body: "Whole-PR note" });
      expect(created.status).toBe(201);
      const { id } = JSON.parse(created.body);
      expect(JSON.parse(created.body)).toMatchObject({ path: null, line: null, side: null, branch: "feature" });

      const edited = await call(`/notes/${id}`, "PATCH", { body: "Edited" });
      expect(edited.status).toBe(200);
      expect(JSON.parse((await call("/notes?branch=feature", "GET")).body)).toMatchObject([{ id, path: null, body: "Edited" }]);
      expect((await call(`/notes/${id}`, "PATCH", { body: "" })).status).toBe(400);
      expect((await call(`/notes/${id}`, "PATCH", { body: 5 })).status).toBe(400);

      expect((await call(`/notes/${id}`, "DELETE")).status).toBe(200);
      expect(JSON.parse((await call("/notes?branch=feature", "GET")).body)).toEqual([]);
      expect((await call(`/notes/${id}`, "PATCH", { body: "Late" })).status).toBe(404);
    } finally {
      await server.close();
    }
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

  it("judge reviews by GitHub's verdict on the page, in the stack and in the inbox alike", async () => {
    // As seen live: the bottom PR (into main) needs a review; the ones above are approved
    // by GitHub (a bot's approval) while the same reviewers are still requested on each.
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[0].reviewRequired = true;
    fake.prs[0].requested = ["dev7"];
    for (const p of [fake.prs[0], fake.prs[1], fake.prs[2]]) p.author = "me"; // (all in the inbox)
    for (const p of [fake.prs[1], fake.prs[2]]) {
      p.decision = "APPROVED";
      p.requested = ["dev7"];
    }
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const inbox = await service.inbox({ fresh: true });
    // (Then GitHub's GraphQL fails for a while, as it does on a big repo: pages are read over
    // REST, which carries no review verdict.)
    fake.failOnce("/graphql", 502, 1000);
    const row = (n: number) => inbox.groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === n)?.reviewDecision;
    for (const n of [2, 3]) {
      const detail = await service.detail({ kind: "pr", number: n });
      expect(detail.reviewDecision).toBe("approved");
      expect(detail.reviewDecision).toBe(row(n) ?? "approved");
      expect(detail.stack.find((e) => e.ref.kind === "pr" && e.ref.number === n)?.reviewDecision).toBe("approved");
      // (Merging the stack merges #1 first, which GitHub blocks for want of a review.)
      expect(detail.stack.find((e) => e.ref.kind === "pr" && e.ref.number === 1)?.blockers).toContain("Needs an approving review");
      expect(detail.merge!.stack!.blockers.some((b) => b.startsWith("#1: "))).toBe(true);
    }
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

/** Time passing, for what the server keeps by the clock (only Date moves; timers run as ever). */
function later(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

describe("auto-merge", () => {
  afterEach(() => vi.useRealTimers());
  // #4 is yours, on the trunk, and waits for an approving review.
  const setup = async (options: { allowAutoMerge?: boolean } = {}) => {
    const fake = fakeGitHub({ prs: 12, ...options });
    fake.prs[3].reviewRequired = true;
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const inboxItem = async (number: number) =>
      (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === number);
    return { fake, service, inboxItem };
  };

  it("turns on and off, showing in the page and the inbox", async () => {
    const { fake, service, inboxItem } = await setup();
    const before = await service.detail({ kind: "pr", number: 4 });
    expect(before.merge!.auto).toEqual({ possible: true });
    expect(before.autoMerge).toBeNull();
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();

    const on = await service.setAutoMerge(4, true);
    expect(on.autoMerge).toMatchObject({ method: "squash", enabledBy: "me" });
    expect(fake.prs[3].autoMerge?.method).toBe("SQUASH");
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toMatchObject({ method: "squash", enabledBy: "me" });
    expect((await inboxItem(4))!.autoMerge).toBe(true);

    expect((await service.setAutoMerge(4, false)).autoMerge).toBeNull();
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
  });

  it("shows it over REST, but doesn't offer it where GraphQL (which turns it on) is blocked", async () => {
    const fake = fakeGitHub({ prs: 12, graphql: false, required: ["test"] });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    // (#1's required check is still running: GitHub's merge state is blocked.)
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.auto).toEqual({ possible: false, reason: "Merge when ready needs GitHub's GraphQL API, which is blocked here", explain: true });
    fake.prs[0].autoMerge = { method: "MERGE", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(READ_LAG_MS);
    service.invalidate({ kind: "pr", number: 1 });
    expect((await service.detail({ kind: "pr", number: 1 })).autoMerge).toMatchObject({ method: "merge", enabledBy: "dev1" });
  });

  it("isn't possible when the repository doesn't allow it", async () => {
    const { service } = await setup({ allowAutoMerge: false });
    const detail = await service.detail({ kind: "pr", number: 4 });
    expect(detail.merge!.auto).toEqual({ possible: false, reason: "Merge when ready is off for this repository (Settings → General → Allow auto-merge)", explain: true });
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ status: 409, code: "AUTO_MERGE_UNAVAILABLE" });
  });

  it("isn't possible when the PR can be merged now, or is a draft, or not on the trunk", async () => {
    const { fake, service } = await setup();
    // #5 is clean: nothing to wait for.
    expect((await service.detail({ kind: "pr", number: 5 })).merge!.auto).toEqual({ possible: false, reason: "It can be merged now" });
    await fake.setDraft(4, true);
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toMatchObject({ possible: false, reason: "PR is still a draft" });
    // #3 is built on #2.
    expect((await service.detail({ kind: "pr", number: 3 })).merge!.auto.possible).toBe(false);
  });

  it("follows GitHub's merge state, not pile's own blockers", async () => {
    const { fake, service } = await setup();
    const auto = async (number: number) => (await service.detail({ kind: "pr", number })).merge!.auto;
    // #1's check is still running, so pile blocks the merge; but nothing is required, GitHub says clean.
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.single.blockers.length).toBeGreaterThan(0);
    expect(await auto(1)).toEqual({ possible: false, reason: "It can be merged now" });
    // Unstable (a failing check that isn't required) and has-hooks can be merged now too.
    for (const mergeState of ["UNSTABLE", "HAS_HOOKS"] as const) {
      fake.prs[3].mergeState = mergeState;
      service.invalidate({ kind: "pr", number: 4 });
      expect(await auto(4)).toEqual({ possible: false, reason: "It can be merged now" });
    }
    // Behind the base: GitHub waits for it to be brought up to date, so it's offered.
    fake.prs[3].mergeState = "BEHIND";
    service.invalidate({ kind: "pr", number: 4 });
    expect(await auto(4)).toEqual({ possible: true });
  });

  it("offers it while a required check is still running", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["test"] });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.auto).toEqual({ possible: true });
    // #5's checks all passed.
    expect((await service.detail({ kind: "pr", number: 5 })).merge!.auto.possible).toBe(false);
  });

  it("is only offered into the trunk (another base may be a merged PR's dead branch)", async () => {
    const { fake, service } = await setup();
    fake.prs[3].base = "old/merged-branch";
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: false, reason: "Based on old/merged-branch, not main" });
  });

  it("answers with GitHub's own word, and keeps it over reads that lag", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.detail({ kind: "pr", number: 4 });
    // Reads (and search) trail by a moment from here on.
    fake.freezeSearch({ reads: true });
    const octokit = (service as unknown as { octokit: { pulls: { get: (...a: unknown[]) => unknown } } }).octokit;
    let restReads = 0;
    const get = octokit.pulls.get.bind(octokit.pulls);
    octokit.pulls.get = (...a: unknown[]) => (restReads++, get(...a));

    const on = await service.setAutoMerge(4, true);
    expect(on.autoMerge).toMatchObject({ method: "squash", enabledBy: "me" });
    expect(restReads).toBe(0);
    // The page and the inbox still read the old state from GitHub, but say what it was told.
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toMatchObject({ method: "squash" });
    expect((await inboxItem(4))!.autoMerge).toBe(true);

    fake.catchUp();
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toMatchObject({ method: "squash" });
    // Turning it off is kept just the same.
    fake.freezeSearch({ reads: true });
    expect((await service.setAutoMerge(4, false)).autoMerge).toBeNull();
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
  });

  it("keeps its word on the inbox while search lags, even after a page read agrees", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.inbox({ fresh: true });
    fake.freezeSearch();
    await service.setAutoMerge(4, true);
    // The page reads the new state; the inbox's search hasn't caught up.
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
    expect((await inboxItem(4))!.autoMerge).toBe(true);
    expect((await inboxItem(4))!.autoMerge).toBe(true);
  });

  it("shows a change made elsewhere on a row reused over REST", async () => {
    const fake = fakeGitHub({ prs: 12, graphql: false });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const row = async () => (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    expect((await row()).autoMerge).toBeUndefined();
    // Turned on on github.com: neither the update time nor the head moves.
    fake.prs[0].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(SEARCH_LAG_MS);
    service.refreshAll();
    expect((await row()).autoMerge).toBe(true);
    fake.prs[0].autoMerge = null;
    later(SEARCH_LAG_MS);
    service.refreshAll();
    expect((await row()).autoMerge).toBeUndefined();
  });

  it("keeps its own word over reads made just after it, not over later ones", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    // Someone turns it off on github.com: a read made moments after ours may only be trailing it.
    fake.prs[3].autoMerge = null;
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
    // A read made well after says what's there now.
    later(READ_LAG_MS);
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
  });

  it("never goes back to an older state: a read that differs within moments of a newer one is trailing it", async () => {
    const { fake, service } = await setup();
    const shown = async () => (service.invalidate({ kind: "pr", number: 4 }), (await service.detail({ kind: "pr", number: 4 })).autoMerge);
    expect(await shown()).toBeNull();
    // Turned on elsewhere, and read a while later.
    fake.prs[3].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(READ_LAG_MS);
    expect(await shown()).toMatchObject({ enabledBy: "dev1" });
    // A read a moment after that says it's off (a replica a second behind, or turned off
    // that very moment: no telling): what was seen stands...
    fake.prs[3].autoMerge = null;
    expect(await shown()).toMatchObject({ enabledBy: "dev1" });
    // ...until a read made long enough after it says the same.
    later(READ_LAG_MS);
    expect(await shown()).toBeNull();
  });

  it("keeps its word on an inbox built while search trailed the change, however long that inbox is served", async () => {
    const { fake, service } = await setup();
    await service.inbox({ fresh: true });
    fake.freezeSearch();
    await service.setAutoMerge(4, true);
    // Rebuilt at once, from a search that hasn't caught up: corrected.
    const row = async (fresh: boolean) => (await service.inbox({ fresh })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 4)!;
    expect((await row(true)).autoMerge).toBe(true);
    fake.catchUp();
    // A minute and more later that inbox is still what's served first (its rebuild is on
    // its way): it says the same.
    later(2 * 60_000);
    expect((await row(false)).autoMerge).toBe(true);
  });

  it("dates an inbox by its own read, not by an older PR list kept for pages", async () => {
    const { fake, service, inboxItem } = await setup();
    // The shared PR list is read now, and kept (nothing changes it).
    await service.inbox({ fresh: true });
    later(60_000);
    // A page read says off; turned on elsewhere a while later.
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
    fake.prs[3].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(SEARCH_LAG_MS);
    // The inbox's own read, made now, says on.
    expect((await inboxItem(4))!.autoMerge).toBe(true);
  });

  it("dates the PR list the full inbox leaves for pages by when it was asked, not when it came", async () => {
    const { service } = await setup();
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    let asked = 0;
    octokit.graphql = Object.assign(async (q: string, v: Record<string, unknown>) => {
      if (!(q.includes("query PileInbox") && q.includes("additions"))) return real(q, v);
      asked = Date.now();
      const answer = await real(q, v);
      later(12_000); // (a slow answer)
      return answer;
    }, real);
    await service.inbox({ fresh: true });
    expect(asked).toBeGreaterThan(0);
    const { readAt } = (service as unknown as { openPRs: { readAt: number } }).openPRs;
    expect(readAt).toBeLessThanOrEqual(asked);
    expect(readAt).toBeGreaterThan(asked - 1_000);
  });

  it("takes an inbox read made moments after a page read, and saying otherwise, for trailing it", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.inbox({ fresh: true });
    // Search stops seeing changes; auto-merge is turned on elsewhere, and the page reads it.
    fake.freezeSearch();
    fake.prs[3].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(READ_LAG_MS);
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
    // Moments later the inbox's search still says off: it may be trailing, so on stands.
    later(READ_LAG_MS - 1_000);
    expect((await inboxItem(4))!.autoMerge).toBe(true);
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
  });

  it("keeps our own change over the inbox's search for a minute, and over a read of the PR for moments", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.setAutoMerge(4, true);
    await service.inbox({ fresh: true });
    // Search stops seeing changes (it still says on); we turn it off.
    fake.freezeSearch();
    await service.setAutoMerge(4, false);
    later(2 * READ_LAG_MS);
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
    // Turned on again elsewhere: a read of the PR made after it says so, and that's believed.
    fake.prs[3].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    later(READ_LAG_MS);
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toMatchObject({ enabledBy: "dev1" });
    expect((await inboxItem(4))!.autoMerge).toBe(true);
  });

  it("allows search's REST fallback the search lag too: its shared list may come from the search", async () => {
    const fake = fakeGitHub({ prs: 12, graphql: false });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    fake.prs[0].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    expect((await service.detail({ kind: "pr", number: 1 })).autoMerge).toMatchObject({ enabledBy: "dev1" });
    // The shared list read seconds later says off: it may be trailing that page read.
    fake.prs[0].autoMerge = null;
    later(2 * READ_LAG_MS);
    service.refreshAll();
    expect((await service.search("PR 1")).find((i) => i.ref.kind === "pr" && i.ref.number === 1)?.autoMerge).toBe(true);
  });

  describe("in a GitHub stack", () => {
    // GitHub stack #1 → #2 → #3, all yours; #1's required check is still running.
    const stackSetup = async () => {
      const fake = fakeGitHub({ prs: 12, nativeStacks: [[1, 2, 3]], required: ["test"] });
      fake.prs[1].author = fake.prs[2].author = "me";
      const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
      const page = async (number: number) => (service.invalidate({ kind: "pr", number }), service.detail({ kind: "pr", number }));
      const rows = async () => {
        const items = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items);
        return [1, 2, 3].map((n) => !!items.find((i) => i.ref.kind === "pr" && i.ref.number === n)?.autoMerge);
      };
      return { fake, service, page, rows };
    };

    it("is offered for the stack up to the PR, not refused for being based on the PR below", async () => {
      const { page } = await stackSetup();
      expect((await page(1)).merge!.auto).toEqual({ possible: true, stack: [1] });
      expect((await page(2)).merge!.auto).toEqual({ possible: true, stack: [1, 2] });
      expect((await page(3)).merge!.auto).toEqual({ possible: true, stack: [1, 2, 3] });
    });

    it("turns on for the PR and every one below it, shown on each of their pages and rows, and off from any of them", async () => {
      const { fake, service, page, rows } = await stackSetup();
      expect((await page(1)).autoMerge).toBeNull();
      // (GitHub refuses it for a stacked PR unless it's for the stack: the fake does too.)
      const on = await service.setAutoMerge(2, true);
      // #1's page, read before, is read again: it's covered now.
      expect((await service.detail({ kind: "pr", number: 1 })).autoMerge).toMatchObject({ heldBy: 2 });
      expect(on).toMatchObject({ autoMerge: { method: "squash", enabledBy: "me", stack: [1, 2] }, prs: [1, 2] });
      expect(fake.prs.slice(0, 3).map((p) => !!p.autoMerge)).toEqual([false, true, false]);
      expect((await page(2)).autoMerge).toMatchObject({ method: "squash", enabledBy: "me", stack: [1, 2] });
      expect((await page(2)).autoMerge!.heldBy).toBeUndefined();
      // #1 has none of its own on GitHub: #2's covers it.
      expect((await page(1)).autoMerge).toMatchObject({ stack: [1, 2], heldBy: 2 });
      expect((await page(3)).autoMerge).toBeNull();
      expect(await rows()).toEqual([true, true, false]);
      // Turning it on from #1 would change nothing on GitHub (and it would answer "none").
      await expect(service.setAutoMerge(1, true)).rejects.toMatchObject({ status: 409, code: "AUTO_MERGE_ON" });

      // Cancelled from #1, the PR it covers: off for the stack.
      expect(await service.setAutoMerge(1, false)).toEqual({ autoMerge: null, prs: [1, 2] });
      expect(fake.prs[1].autoMerge).toBeNull();
      expect((await page(1)).autoMerge).toBeNull();
      expect((await page(2)).autoMerge).toBeNull();
      expect(await rows()).toEqual([false, false, false]);
    });

    it("moves up when turned on from a PR higher up, covering the whole stack", async () => {
      const { fake, service, page, rows } = await stackSetup();
      await service.setAutoMerge(2, true);
      expect((await service.setAutoMerge(3, true)).autoMerge).toMatchObject({ stack: [1, 2, 3] });
      expect(fake.prs.slice(0, 3).map((p) => !!p.autoMerge)).toEqual([false, false, true]);
      expect((await page(1)).autoMerge).toMatchObject({ stack: [1, 2, 3], heldBy: 3 });
      expect((await page(2)).autoMerge).toMatchObject({ stack: [1, 2, 3], heldBy: 3 });
      expect(await rows()).toEqual([true, true, true]);
      await service.setAutoMerge(3, false);
      expect(fake.prs[2].autoMerge).toBeNull();
      expect(await rows()).toEqual([false, false, false]);
    });

    it("shows one turned on elsewhere on the PRs it covers, in the inbox before any page is read", async () => {
      const { fake, service, page, rows } = await stackSetup();
      // (No pages read in the background, which would find the stack too.)
      (service as unknown as { warmedOnce: boolean }).warmedOnce = true;
      expect(await rows()).toEqual([false, false, false]);
      fake.prs[1].autoMerge = { method: "MERGE", by: "dev1", at: "2026-11-01T00:00:00Z" };
      later(SEARCH_LAG_MS);
      service.refreshAll();
      expect(await rows()).toEqual([true, true, false]);
      expect((await page(1)).autoMerge).toMatchObject({ stack: [1, 2], heldBy: 2 });
      expect((await page(2)).autoMerge).toMatchObject({ method: "merge", enabledBy: "dev1", stack: [1, 2] });
    });

    it("stays on, held by the PR above, when GitHub won't turn it off from a PR it covers", async () => {
      const { fake, service, page } = await stackSetup();
      fake.prs[1].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
      expect((await page(1)).autoMerge).toMatchObject({ stack: [1, 2], heldBy: 2 });
      const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
      const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
      const message = "Can't disable auto-merge for this pull request.";
      octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => (q.includes("disablePullRequestAutoMerge") ? Promise.reject(Object.assign(new Error(message), { errors: [{ message }] })) : real(q, v)), real);
      await expect(service.setAutoMerge(1, false)).rejects.toMatchObject({ code: "CANT_DISABLE" });
      expect((await page(1)).autoMerge).toMatchObject({ stack: [1, 2], heldBy: 2 });
      expect((await page(2)).autoMerge).toMatchObject({ enabledBy: "dev1", stack: [1, 2] });
    });

    it("isn't offered once every PR it would cover can be merged now", async () => {
      const { fake, page } = await stackSetup();
      fake.prs[0].checks = fake.prs[0].checks.map((c) => ({ ...c, status: "completed" as const, conclusion: "success" }));
      expect((await page(2)).merge!.auto).toEqual({ possible: false, reason: "The stack can be merged now" });
      expect((await page(1)).merge!.auto).toEqual({ possible: false, reason: "It can be merged now" });
    });
  });

  it("dates a page read over REST from after the GraphQL attempt that failed", async () => {
    const { service } = await setup();
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    let failedAt = 0;
    octokit.graphql = Object.assign(async (q: string, v: Record<string, unknown>) => {
      if (!q.includes("query PilePR")) return real(q, v);
      later(8_000); // (a slow failure)
      failedAt = Date.now();
      throw Object.assign(new Error("timeout"), { status: 502 });
    }, real);
    const page = await service.detail({ kind: "pr", number: 4 });
    void page;
    const internals = service as unknown as { memo: Map<string, { value: Promise<object> }>; autoMergeReads: WeakMap<object, { at: { asked: number } }> };
    const read = internals.autoMergeReads.get(await internals.memo.get("pr/4")!.value);
    expect(failedAt).toBeGreaterThan(0);
    expect(read!.at.asked).toBeGreaterThanOrEqual(failedAt);
  });

  it("is off once our PR is a draft again, even while reads still have it on", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.setAutoMerge(4, true);
    // Reads trail from here on; GitHub turns auto-merge off for a draft.
    fake.freezeSearch({ reads: true });
    const detail = await service.update(4, { draft: true });
    expect(fake.prs[3].autoMerge).toBeNull();
    expect(detail.state).toBe("draft");
    expect(detail.autoMerge).toBeNull();
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
  });

  it("asks the repository's setting once over REST", async () => {
    const fake = fakeGitHub({ prs: 12, graphql: false, allowAutoMerge: false });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.auto.possible).toBe(false);
  });

  it("reads the repository's setting again on a refresh (the page says to change it)", async () => {
    // (GraphQL down for a moment, not blocked: REST reads, and the setting from REST.)
    const fake = fakeGitHub({ prs: 12, graphql: false, graphqlOutage: true, allowAutoMerge: false, required: ["test"] });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.auto.explain).toBe(true);
    fake.setAllowAutoMerge(true);
    // The refresh button, and the page read again past the cache.
    service.refreshAll();
    service.invalidate({ kind: "pr", number: 1 });
    expect((await service.detail({ kind: "pr", number: 1 })).merge!.auto).toEqual({ possible: true });
  });

  it("says what GitHub refused", async () => {
    const { fake, service } = await setup();
    await service.detail({ kind: "pr", number: 4 });
    // GitHub's answer changes between our read and the request: the repository stops allowing it.
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    const refuse = (message: string) => {
      octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => (q.includes("PullRequestAutoMerge") ? Promise.reject(Object.assign(new Error(message), { errors: [{ message }] })) : real(q, v)), real);
    };
    refuse("Pull request Auto merge is not allowed for this repository");
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "AUTO_MERGE_NOT_ALLOWED", message: "Merge when ready is off for this repository (Settings → General → Allow auto-merge)" });
    refuse("Pull request is in clean status");
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "ALREADY_CLEAN", message: "It can be merged now" });
    refuse("Pull request is in unstable status");
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "ALREADY_CLEAN", message: "It can be merged now" });
    refuse("Can’t disable auto-merge for this pull request.");
    await expect(service.setAutoMerge(4, false)).rejects.toMatchObject({ code: "CANT_DISABLE", message: "GitHub wouldn't turn it off (it may be merging the PR right now)" });
    refuse("Something odd");
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "AUTO_MERGE_FAILED", message: "Something odd" });
    expect(fake.prs[3].autoMerge).toBeUndefined();
  });

  it("is offered on a PR with conflicts: GitHub takes it and waits for them to be resolved", async () => {
    const fake = fakeGitHub({ prs: 12 });
    fake.prs[3].mergeState = "DIRTY";
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const detail = await service.detail({ kind: "pr", number: 4 });
    expect([detail.mergeableState, detail.merge!.auto]).toEqual(["dirty", { possible: true }]);
    await service.setAutoMerge(4, true);
    expect(fake.prs[3].autoMerge?.method).toBe("SQUASH");
  });

  it("isn't offered where GitHub says it wouldn't take it from you", async () => {
    const { fake, service } = await setup();
    fake.prs[3].autoMergeDenied = true;
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: false, reason: "GitHub won't turn on merge when ready for this PR right now", explain: true });
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ status: 409, code: "AUTO_MERGE_UNAVAILABLE" });
  });

  it("offers it again right after a cancel, while reads still say it's on", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    fake.freezeSearch({ reads: true });
    await service.setAutoMerge(4, false);
    // (The read still has it on, so GitHub's "can enable" is false: that's not a refusal.)
    const detail = await service.detail({ kind: "pr", number: 4 });
    expect([detail.autoMerge, detail.merge!.auto]).toEqual([null, { possible: true }]);
  });

  it("judges a page served from the cache by what's known when it's served", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.setAutoMerge(4, true);
    // Turned off elsewhere a moment later: a read made then may only be trailing ours.
    fake.prs[3].autoMerge = null;
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
    // A read made well after it (the inbox's, past a minute) says off: the same cached page says so too.
    later(SEARCH_LAG_MS);
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
  });

  it("reads the page anew after GitHub refuses", async () => {
    const { fake, service } = await setup();
    await service.detail({ kind: "pr", number: 4 });
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    octokit.graphql = Object.assign(
      (q: string, v: Record<string, unknown>) => {
        if (!q.includes("PullRequestAutoMerge")) return real(q, v);
        // Its last required check passed between our read and the request.
        fake.prs[3].reviewRequired = false;
        const message = "Pull request is in clean status";
        return Promise.reject(Object.assign(new Error(message), { errors: [{ message }] }));
      },
      real,
    );
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "ALREADY_CLEAN" });
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: false, reason: "It can be merged now" });
  });

  it("keeps its word when GitHub won't turn it off (it's merging), over reads that lag", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    // Reads trail our enable from here.
    fake.prs[3].autoMerge = null;
    fake.freezeSearch({ reads: true });
    fake.prs[3].autoMerge = { method: "SQUASH", by: "me", at: "2026-11-01T00:00:00Z" };
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => {
      if (!q.includes("PullRequestAutoMerge")) return real(q, v);
      const message = "Can't disable auto-merge for this pull request.";
      return Promise.reject(Object.assign(new Error(message), { errors: [{ message }] }));
    }, real);
    await expect(service.setAutoMerge(4, false)).rejects.toMatchObject({ code: "CANT_DISABLE" });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
  });

  it("offers it while GraphQL has only failed for a moment", async () => {
    const { service } = await setup();
    (service as unknown as { graphqlFailed: (e: unknown) => void }).graphqlFailed(new Error("timeout"));
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: true });
  });

  it("keeps its word over lagging reads when GitHub refuses something else", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    await service.setAutoMerge(4, false);
    // Reads still say it's on; then a refusal that says nothing about it (the PR can merge now).
    fake.prs[3].autoMerge = { method: "SQUASH", by: "me", at: "2026-11-01T00:00:00Z" };
    fake.freezeSearch({ reads: true });
    fake.prs[3].autoMerge = null;
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => {
      if (!q.includes("PullRequestAutoMerge")) return real(q, v);
      const message = "Pull request is in clean status";
      return Promise.reject(Object.assign(new Error(message), { errors: [{ message }] }));
    }, real);
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "ALREADY_CLEAN" });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
  });

  it("judges a cached page by its own read, not by a later read that wasn't kept", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    // The cached page read it on.
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
    // A read that lands late and isn't kept (a refresh invalidated meanwhile) saw it off.
    fake.prs[3].autoMerge = null;
    await (service as unknown as { prDetail: (n: number) => Promise<unknown> }).prDetail(4);
    fake.prs[3].autoMerge = { method: "SQUASH", by: "me", at: "2026-11-01T00:00:00Z" };
    later(READ_LAG_MS);
    // Later on, the cached page shows what it read: on, as GitHub has it.
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).not.toBeNull();
  });

  it("judges a cached page whose files couldn't be read by what's known when it's served", async () => {
    const { fake, service, inboxItem } = await setup();
    await service.setAutoMerge(4, true);
    fake.prs[3].autoMerge = null;
    // REST's quota is used up: the page comes without its files.
    fake.failOnce("/repos/o/r/pulls/4/files", 429, 100);
    service.invalidate({ kind: "pr", number: 4 });
    const page = await service.detail({ kind: "pr", number: 4 });
    expect([!!page.filesUnavailable, page.autoMerge !== null]).toEqual([true, true]);
    later(SEARCH_LAG_MS);
    expect((await inboxItem(4))!.autoMerge).toBeUndefined();
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toBeNull();
  });

  it("follows GitHub when a later cancel is refused: it's on again (someone turned it back on)", async () => {
    const { fake, service } = await setup();
    await service.setAutoMerge(4, true);
    await service.setAutoMerge(4, false);
    // Turned on again elsewhere; our next cancel is refused (it's merging).
    fake.prs[3].autoMerge = { method: "SQUASH", by: "dev1", at: "2026-11-01T00:00:00Z" };
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => {
      if (!q.includes("PullRequestAutoMerge")) return real(q, v);
      const message = "Can't disable auto-merge for this pull request.";
      return Promise.reject(Object.assign(new Error(message), { errors: [{ message }] }));
    }, real);
    await expect(service.setAutoMerge(4, false)).rejects.toMatchObject({ code: "CANT_DISABLE" });
    expect((await service.detail({ kind: "pr", number: 4 })).autoMerge).toMatchObject({ enabledBy: "dev1" });
  });

  it("doesn't take GitHub's no while it's still working out the merge state", async () => {
    const { fake, service } = await setup();
    fake.prs[3].autoMergeDenied = true;
    fake.prs[3].mergeState = "UNKNOWN";
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: true });
  });

  it("is offered right after the PR is marked ready, while reads still see a draft", async () => {
    const { fake, service } = await setup();
    await fake.setDraft(4, true);
    fake.prs[3].mergeState = "DRAFT";
    service.invalidate({ kind: "pr", number: 4 });
    await service.detail({ kind: "pr", number: 4 });
    // Reads trail from here: GitHub's last word is still "a draft" (so it says no to auto-merge).
    fake.freezeSearch({ reads: true });
    await service.update(4, { draft: false });
    service.invalidate({ kind: "pr", number: 4 });
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toEqual({ possible: true });
  });

  it("stops offering it once the mutation finds GraphQL blocked, on a server reading over REST", async () => {
    const { service } = await setup();
    // Reading over REST from the start (PILE_REVIEW_REST): GraphQL never tried.
    (service as unknown as { graphqlOffUntil: number }).graphqlOffUntil = Infinity;
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto.possible).toBe(true);
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    octokit.graphql = Object.assign(() => Promise.reject(Object.assign(new Error("GraphQL is blocked here"), { status: 403 })), octokit.graphql as object);
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "GRAPHQL_UNAVAILABLE" });
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toMatchObject({ possible: false, explain: true });
    // (Still REST-only: how pages are read is left alone.)
    expect((service as unknown as { graphqlOffUntil: number }).graphqlOffUntil).toBe(Infinity);
  });

  it("doesn't turn GraphQL reads off when only the mutation is blocked", async () => {
    const { service } = await setup();
    const octokit = (service as unknown as { octokit: { graphql: unknown } }).octokit;
    const real = octokit.graphql as (q: string, v: Record<string, unknown>) => Promise<unknown>;
    octokit.graphql = Object.assign((q: string, v: Record<string, unknown>) => (q.includes("PullRequestAutoMerge") ? Promise.reject(Object.assign(new Error("GraphQL mutations are blocked here"), { status: 403 })) : real(q, v)), real);
    await expect(service.setAutoMerge(4, true)).rejects.toMatchObject({ code: "GRAPHQL_UNAVAILABLE" });
    expect((service as unknown as { graphqlOffUntil: number }).graphqlOffUntil).toBe(0);
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toMatchObject({ possible: false, explain: true });
  });

  it("keeps GraphQL blocked through a later failure of another kind", async () => {
    const { service } = await setup();
    const failed = (service as unknown as { graphqlFailed: (e: unknown) => void }).graphqlFailed.bind(service);
    failed(Object.assign(new Error("GraphQL is blocked here"), { status: 403 }));
    failed(new Error("timeout"));
    expect((await service.detail({ kind: "pr", number: 4 })).merge!.auto).toMatchObject({ possible: false, explain: true });
  });

  it("answers the endpoint with the new state, and rejects a body without it", async () => {
    const seen: Array<[number, boolean]> = [];
    const service = {
      invalidate: () => {},
      setAutoMerge: async (n: number, enabled: boolean) => (seen.push([n, enabled]), { autoMerge: enabled ? { method: "squash", enabledBy: "me", enabledAt: null } : null }),
    } as unknown as ReviewService;
    const server = await startReviewServer({ service, initial: null, token: "secret", webRoot: webRoot() });
    try {
      const headers = { "x-pile-token": "secret", "content-type": "application/json" };
      const on = await get(server.port, "/api/pr/4/auto-merge", headers, "POST", JSON.stringify({ enabled: true }));
      expect([on.status, JSON.parse(on.body).autoMerge.method]).toEqual([200, "squash"]);
      expect(seen).toEqual([[4, true]]);
      expect((await get(server.port, "/api/pr/4/auto-merge", headers, "POST", JSON.stringify({}))).status).toBe(400);
      expect((await get(server.port, "/api/pr/4/auto-merge", headers, "POST", "null")).status).toBe(400);
    } finally {
      await server.close();
    }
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

  it("answers a page asked for while its draft change is on its way once the change is done", async () => {
    // (A page whose own answer was lost on the way asks again at once: not from before it.)
    const { fake, service } = await setup();
    expect((await service.detail({ kind: "pr", number: 1 })).state).toBe("draft");
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const prs = (fake.github as unknown as { prs: { markReadyForReview: (n: number) => Promise<unknown> } }).prs;
    const ready = prs.markReadyForReview;
    prs.markReadyForReview = async (n) => (await slow, ready(n));
    const change = service.update(1, { draft: false });
    const page = service.detail({ kind: "pr", number: 1 });
    release();
    expect((await page).state).toBe("open");
    expect((await change).state).toBe("open");
  });

  it("answers a page asked for once its draft change is done, not after the rest of the edit", async () => {
    const { service } = await setup();
    expect((await service.detail({ kind: "pr", number: 1 })).state).toBe("draft");
    // The labels in the same edit take their time.
    const octokit = (service as unknown as { octokit: { issues: { setLabels: (...a: unknown[]) => Promise<unknown> } } }).octokit;
    let release!: () => void;
    octokit.issues.setLabels = () => new Promise((resolve) => (release = () => resolve({ data: [] })));
    const change = service.update(1, { draft: false, labels: ["x"] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await service.detail({ kind: "pr", number: 1 })).state).toBe("open");
    release();
    await change;
  });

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
    const detail = await page(fake, 1);
    expect(detail.merge!.single.blockers).toEqual(["Waiting for required check: e2e"]);
    // Listed among its checks, as GitHub lists it ("Expected"), without counting as reported.
    expect(detail.checks.filter((c) => c.expected)).toEqual([expect.objectContaining({ name: "e2e", state: "pending", required: true })]);
    expect(detail.checksSummary.total).toBe(2);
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
    expect(detail.checks.filter((c) => c.expected)).toEqual([expect.objectContaining({ name: "build", state: "none" })]);
    expect(detail.merge!.stack!.warnings.join(" ")).toContain("not run yet");
    // ...but merged one by one, GitHub would refuse it right after moving it: say so.
    expect(detail.merge!.stack!.blockers).toEqual(["#2: Required check not run yet: build (merge from the bottom, one PR at a time)"]);
  });

  it("waits for required checks never run on a PR in a GitHub stack, on its page and its inbox row (GitHub judges it as on the trunk)", async () => {
    // #2 sits on #1 in a GitHub stack; its CI (only for PRs into main) never ran.
    const fake = fakeGitHub({ prs: 12, required: ["build"], nativeStacks: [[1, 2, 3]] });
    withChecks(fake, 1, [["build", "success"]]);
    withChecks(fake, 2, []);
    for (const p of fake.prs.slice(0, 3)) p.author = "me";
    const detail = await page(fake, 2);
    expect(detail.checksSummary.required).toMatchObject({ waiting: ["build"] });
    expect(detail.merge!.stack!.blockers).toEqual(["#2: Waiting for required check: build"]);
    // ...and as a PR below the one whose page it is.
    withChecks(fake, 3, [["build", "success"]]);
    expect((await page(fake, 3)).merge!.stack!.blockers).toEqual(["#2: Waiting for required check: build"]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 2)!;
    expect(row.checks?.required).toMatchObject({ waiting: ["build"] });
    expect(row.checks?.required?.unreported).toBeUndefined();
  });

  it("re-reads an inbox row in a GitHub stack waiting on a required check, and sees it pass (REST inbox)", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"], nativeStacks: [[1, 2, 3]], graphql: false });
    withChecks(fake, 1, [["build", "success"]]);
    withChecks(fake, 2, []);
    for (const p of fake.prs.slice(0, 3)) p.author = "me";
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const row = async () => (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 2)!;
    await service.inbox();
    expect((await row()).checks?.required?.waiting).toEqual(["build"]);
    // It reports on the same head commit: nothing else about the PR changes. (A PR last
    // changed long ago is looked at again every few minutes.)
    withChecks(fake, 2, [["build", "success"]]);
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5 * 60_000 + 1_000);
    try {
      expect((await row()).checks?.required?.waiting).toEqual([]);
    } finally {
      clock.mockRestore();
    }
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

  it("doesn't show an inbox row's required checks running again once they've passed (a draft, say)", async () => {
    // #1 is yours, on the trunk; its required check is running (GitHub: BLOCKED).
    const fake = fakeGitHub({ prs: 12, required: ["test"] });
    withChecks(fake, 1, [["build", "success"], ["test", null]]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const checks = async () => (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!.checks;
    await service.inbox();
    expect((await checks())?.required?.waiting).toEqual(["test"]);
    // It passes (GitHub: CLEAN, which the row says directly)...
    withChecks(fake, 1, [["build", "success"], ["test", "success"]]);
    expect((await checks())?.required).toEqual({ failing: [], waiting: [] });
    // ...and the PR becomes a draft moments later: GitHub's merge state no longer says,
    // so the row is judged by name again: not by the names read while it ran.
    await fake.setDraft(1, true);
    expect((await checks())?.required?.waiting).toEqual([]);
  });

  it("reads an inbox row's checks by name again once GitHub's merge state says a required one waits (a re-run)", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["test"] });
    withChecks(fake, 1, [["build", "success"], ["test", "success"]]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    const checks = async () => (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!.checks;
    await service.inbox();
    expect((await checks())?.required).toEqual({ failing: [], waiting: [] });
    // Re-run on github.com, same head: GitHub says blocked.
    withChecks(fake, 1, [["build", "success"], ["test", null]]);
    expect((await checks())?.required?.waiting).toEqual(["test"]);
  });

  it("doesn't take a checks read that failed for 'none reported' on the page", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"], graphql: false }); // (checks over REST)
    withChecks(fake, 1, [["build", "success"]]);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 502, 100);
    const detail = await page(fake, 1);
    fake.recover();
    expect(detail.merge!.single.blockers.join(" ")).not.toMatch(/required check/i);
  });

  it("doesn't judge required checks by name when check runs can't be read (403)", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"], graphql: false });
    withChecks(fake, 1, [["build", "success"]]);
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 100);
    const detail = await page(fake, 1);
    fake.recover();
    // Unjudged: no "waiting for required check" for a check it couldn't read.
    expect(detail.merge!.single.blockers.join(" ")).not.toMatch(/required check/i);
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

  it("counts an inbox row's optional failures by name, as its page does, where GitHub's merge state settled it", async () => {
    // lint (optional) fails in two runs (matrix legs): one check by name, not two.
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"], ["lint", "failure"]]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    // (Still settled by GitHub's merge state: mergeable.)
    expect(row.checks?.required).toEqual({ failing: [], waiting: [], optionalFailing: 1 });
    expect((await page(fake, 1)).merge!.single.warnings).toEqual(["1 optional check failing (not required to merge)"]);
  });

  it("reads the trunk's rules alongside the inbox's PR list, not after it", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    const events: string[] = [];
    fake.github.client.api.hook.wrap("request", async (request, options) => {
      const name = String(options.url).includes("/branches/") ? "rules" : String(options.url).includes("graphql") || String(options.url).endsWith("/pulls") ? "list" : "other";
      events.push(`${name}:start`);
      try {
        return await request(options);
      } finally {
        events.push(`${name}:end`);
      }
    });
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox({ fresh: true });
    const lastList = events.lastIndexOf("list:end");
    expect(events.indexOf("rules:start")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("rules:start")).toBeLessThan(lastList);
  });

  it("judges an inbox row into a release branch by that branch's rules, as its page does", async () => {
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    fake.prs[0].base = "release/1";
    withChecks(fake, 1, [["build", "success"], ["lint", "failure"]]);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    expect(row.checks?.required).toMatchObject({ failing: [], waiting: [] });
    const detail = await page(fake, 1);
    expect(detail.checksSummary.required).toMatchObject({ failing: [], waiting: [] });
  });

  it("doesn't call an inbox row's or page's checks judged when they couldn't be read (rules requiring some)", async () => {
    // GitHub: BLOCKED (here: the required check isn't known to have passed). Check runs refused.
    const fake = fakeGitHub({ prs: 12, required: ["build"] });
    withChecks(fake, 1, []);
    fake.prs[0].mergeState = "BLOCKED";
    fake.failOnce(`/repos/o/r/commits/${fake.prs[0].sha}/check-runs`, 403, 1000);
    const service = new ReviewService(await createPile(createCliRepo().dir), fake.github);
    await service.inbox();
    const row = (await service.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!;
    expect(row.checks?.unread).toBe(true);
    const rest = fakeGitHub({ prs: 12, required: ["build"], graphql: false });
    withChecks(rest, 1, [["build", "success"]]);
    rest.failOnce(`/repos/o/r/commits/${rest.prs[0].sha}/check-runs`, 403, 1000);
    expect((await page(rest, 1)).checksSummary.unread).toBe(true);
    // (The inbox over REST too.)
    const restService = new ReviewService(await createPile(createCliRepo().dir), rest.github);
    await restService.inbox();
    expect((await restService.inbox({ fresh: true })).groups.flatMap((g) => g.items).find((i) => i.ref.kind === "pr" && i.ref.number === 1)!.checks?.unread).toBe(true);
    // Nothing required: nothing to judge, so not marked.
    const open = fakeGitHub({ prs: 12, graphql: false });
    open.failOnce(`/repos/o/r/commits/${open.prs[0].sha}/check-runs`, 403, 1000);
    expect((await page(open, 1)).checksSummary.unread).toBeUndefined();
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
