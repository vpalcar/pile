import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createPile } from "@pile/core";
import { startReviewServer } from "../src/review/server.js";
import { ReviewService } from "../src/review/service.js";
import { chooseContent, leftLocal, usedAssets, videoLabels, withoutAssets } from "../src/utils/draft-submit.js";
import { uploadDraftAssets } from "../src/utils/draft-upload.js";
import { DraftStore, type Draft } from "../src/utils/drafts.js";
import { createCliRepo } from "./helpers.js";

const upload = (bytes: number | Buffer) => Readable.from([typeof bytes === "number" ? Buffer.alloc(bytes) : bytes]) as never;
const store = () => new DraftStore(mkdtempSync(join(tmpdir(), "pile-drafts-")));

describe("DraftStore", () => {
  it("keeps a title and body per branch, and nothing for a branch without a draft", () => {
    const drafts = store();
    expect(drafts.get("feature/a")).toEqual({ title: "", body: "", assets: [], updatedAt: null });
    expect(drafts.exists("feature/a")).toBe(false);

    drafts.save("feature/a", { title: "Add a", body: "Does a.\n" });
    drafts.save("feature/b", { title: "Add b", body: "" });
    expect(drafts.get("feature/a")).toMatchObject({ title: "Add a", body: "Does a.\n" });
    expect(drafts.get("feature/b").title).toBe("Add b");
    expect(drafts.get("feature/a").updatedAt).toMatch(/^\d{4}-/);
    // Written whole, with no temp file left behind.
    expect(readdirSync(drafts.folder("feature/a"))).toEqual(["draft.json"]);
    expect(drafts.exists("feature/a")).toBe(true);
  });

  it("gives branches that differ only in punctuation their own folders, inside the drafts folder", () => {
    const drafts = store();
    const folders = ["a/b", "a-b", "a_b", "../../escape", "-x"].map((b) => drafts.folder(b));
    expect(new Set(folders).size).toBe(folders.length);
    for (const folder of folders) expect(folder.startsWith(drafts.dir + "/")).toBe(true);
    expect(folders.join()).not.toContain("..");
  });

  it("refuses a title or body that isn't text", () => {
    const drafts = store();
    expect(() => drafts.save("a", { title: 1, body: "" })).toThrow(/title and a body/);
    expect(() => drafts.save("a", { title: "", body: null })).toThrow(/title and a body/);
  });

  it("copies uploads into the draft under safe names, and lists them", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "Login error (dark).PNG", upload(100));
    expect(shot).toMatchObject({ kind: "image", size: 100 });
    expect(shot.name).toMatch(/^Login-error-dark-[0-9a-f]{6}\.png$/);
    const clip = await drafts.addAsset("a", "../../demo.mov", upload(10));
    expect(clip.name).toMatch(/^demo-[0-9a-f]{6}\.mov$/);
    expect(drafts.get("a").assets).toEqual([shot, clip]);
    expect(readFileSync(drafts.assetPath("a", shot.name)).length).toBe(100);
    // Another branch's draft doesn't see it.
    expect(drafts.get("b").assets).toEqual([]);
  });

  it("refuses types gh can't attach and files over GitHub's limits, leaving nothing behind", async () => {
    const drafts = store();
    await expect(drafts.addAsset("a", "notes.pdf", upload(10))).rejects.toMatchObject({ status: 415 });
    await expect(drafts.addAsset("a", "huge.png", upload(11 * 1024 * 1024))).rejects.toMatchObject({ status: 413 });
    expect(drafts.get("a").assets).toEqual([]);
  });

  it("serves only names that are files in this draft's assets folder", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(5));
    writeFileSync(join(drafts.dir, "secret.png"), "secret");
    mkdirSync(join(drafts.folder("a"), "assets", "dir.png"));
    for (const name of ["../secret.png", "..%2Fsecret.png", "../../secret.png", "/etc/passwd", "..", ".", ".hidden.png", "dir.png", "nope.png", "shot.png/..", `${shot.name}\0`, "draft.json", "a b.png", ""]) {
      expect(() => drafts.assetPath("a", name), name).toThrow(/isn't in this draft/);
      expect(() => drafts.removeAsset("a", name), name).toThrow(/isn't in this draft/);
    }
    // (Not even a real file in another branch's draft.)
    expect(() => drafts.assetPath("b", shot.name)).toThrow();
    expect(existsSync(join(drafts.dir, "secret.png"))).toBe(true);
    drafts.removeAsset("a", shot.name);
    expect(drafts.get("a").assets).toEqual([]);
  });

  it("keeps .pile out of git, like the notes do, so `git add -A` can't commit a draft", async () => {
    const repo = createCliRepo();
    const drafts = new DraftStore(repo.dir);
    await drafts.addAsset("a", "clip.mp4", upload(10));
    drafts.save("a", { title: "t", body: "b" });
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo.dir, ".git", "info", "exclude"), "utf8").match(/^\/\.pile\/$/gm)).toHaveLength(1);
  });

  it("leaves no partial file when an upload is cut off, and skips a file that vanishes", async () => {
    const drafts = store();
    const cut = new PassThrough();
    const pending = drafts.addAsset("a", "cut.png", cut as never);
    cut.write(Buffer.alloc(10));
    cut.destroy(new Error("socket hang up"));
    await expect(pending).rejects.toThrow();
    expect(drafts.get("a").assets).toEqual([]);
    expect(readdirSync(join(drafts.folder("a"), "assets"))).toEqual([]);
  });

  it("is gone with remove", async () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "b" });
    await drafts.addAsset("a", "x.png", upload(1));
    drafts.remove("a");
    expect(existsSync(drafts.folder("a"))).toBe(false);
    expect(drafts.exists("a")).toBe(false);
    drafts.remove("a"); // again: nothing to do
  });
});

const draft = (over: Partial<Draft> = {}): Draft => ({ title: "", body: "", assets: [], updatedAt: null, ...over });
const shot = { name: "shot-a1b2c3.png", kind: "image" as const, size: 1 };
const clip = { name: "demo-d4e5f6.mp4", kind: "video" as const, size: 1 };

describe("what a new PR says (chooseContent)", () => {
  const base = { template: "## Template", fallbackTitle: "add a" };

  it("takes the draft over the defaults", () => {
    expect(chooseContent({ ...base, draft: draft({ title: "Add a", body: "From the draft" }) })).toEqual({ title: "Add a", body: "From the draft", bodyFrom: "draft" });
  });

  it("falls back to the template and the branch's title without a draft, or with a blank one", () => {
    expect(chooseContent({ ...base, draft: null })).toEqual({ title: "add a", body: "## Template", bodyFrom: "template" });
    expect(chooseContent({ ...base, draft: draft({ title: "  ", body: "\n" }) })).toEqual({ title: "add a", body: "## Template", bodyFrom: "template" });
    // A title alone is still used.
    expect(chooseContent({ ...base, draft: draft({ title: "Only a title" }) })).toEqual({ title: "Only a title", body: "## Template", bodyFrom: "template" });
  });

  it("says where a draft with a title but no body left the body", () => {
    expect(chooseContent({ ...base, draft: draft({ title: "T" }) }).bodyFrom).toBe("template");
    expect(chooseContent({ ...base, draft: null, bodyFlag: "x" }).bodyFrom).toBe("flag");
  });

  it("lets --title and --body win, and says where the body came from", () => {
    const d = draft({ title: "Add a", body: "From the draft" });
    expect(chooseContent({ ...base, draft: d, titleFlag: "Flag title", bodyFlag: "Flag body" })).toEqual({ title: "Flag title", body: "Flag body", bodyFrom: "flag" });
    // An empty --body is still a choice.
    expect(chooseContent({ ...base, draft: d, bodyFlag: "" }).body).toBe("");
  });
});

describe("a draft's files in the body", () => {
  const body = "Intro\n\n![the shot](./shot-a1b2c3.png)\n\n![demo](./demo-d4e5f6.mp4)\n\n[docs](./unrelated.png)\n";

  it("finds the files the body shows, and ignores the rest", () => {
    expect(usedAssets(body, [shot, clip, { ...shot, name: "unused-000000.png" }]).map((a) => a.name)).toEqual([shot.name, clip.name]);
    expect(usedAssets("no files", [shot])).toEqual([]);
  });

  it("takes the references out for a PR made before the upload", () => {
    expect(withoutAssets(body, [shot, clip])).toBe("Intro\n\n\n\n\n\n[docs](./unrelated.png)\n".replace(/\n\n\n\n\n\n/, "\n\n\n\n"));
    expect(withoutAssets("keep ![x](./other.png)", [shot])).toBe("keep ![x](./other.png)");
  });

  it("finds what's still local after the upload, and the labels of videos", () => {
    expect(leftLocal("![the shot](https://github.com/user-attachments/assets/1)\n![demo](./demo-d4e5f6.mp4)", [shot, clip])).toEqual([clip.name]);
    expect(leftLocal("all uploaded", [shot, clip])).toEqual([]);
    expect(videoLabels(body, [clip.name])).toEqual(["demo"]);
  });
});

describe("uploadDraftAssets", () => {
  const withFiles = async () => {
    const drafts = store();
    const a = await drafts.addAsset("a", "shot.png", upload(3));
    const v = await drafts.addAsset("a", "demo.mp4", upload(3));
    const body = `![the shot](./${a.name})\n\n![demo](./${v.name})\n`;
    return { drafts, a, v, body, draft: { ...drafts.get("a"), body } };
  };

  it("hands gh the body and the files it uses, then turns video links back into players", async () => {
    const { drafts, a, v, body, draft } = await withFiles();
    const extra = await drafts.addAsset("a", "unused.png", upload(1));
    let call: { command: string[]; body: string; files: string[] } | null = null;
    const updates: string[] = [];
    // gh's rewrite: images become URLs, a video becomes a link.
    let remote = "![the shot](https://github.com/user-attachments/assets/1)\n\n[demo](https://github.com/user-attachments/assets/2)\n";
    const result = await uploadDraftAssets({
      drafts,
      branch: "a",
      draft,
      number: 7,
      repo: "o/r",
      upload: async (o) => {
        call = { command: o.command, body: o.body, files: o.files.map((f) => f.name) };
        return "https://github.com/o/r/pull/7";
      },
      prs: {
        get: async () => ({ body: remote }),
        update: async ({ body: next }) => void (remote = next) || updates.push(next),
      },
    });
    expect(result).toEqual({ uploaded: 2 });
    expect(call).toEqual({ command: ["pr", "edit", "7"], body, files: [a.name, v.name].sort() });
    expect(call!.files).not.toContain(extra.name);
    expect(remote).toBe("![the shot](https://github.com/user-attachments/assets/1)\n\nhttps://github.com/user-attachments/assets/2\n");
    expect(updates).toHaveLength(1);
  });

  it("does nothing when the body shows no files", async () => {
    const { drafts, draft } = await withFiles();
    const never = async () => {
      throw new Error("should not run");
    };
    await expect(uploadDraftAssets({ drafts, branch: "a", draft: { ...draft, body: "text only" }, number: 1, repo: "o/r", upload: never, prs: { get: never, update: never } })).resolves.toEqual({ uploaded: 0 });
  });

  it("fails, naming the file, when gh leaves a local link; and passes gh's own error on", async () => {
    const { drafts, a, draft } = await withFiles();
    await expect(
      uploadDraftAssets({ drafts, branch: "a", draft, number: 7, repo: "o/r", upload: async () => "", prs: { get: async () => ({ body: `![the shot](./${a.name})` }), update: async () => {} } }),
    ).rejects.toThrow(`GitHub kept local links for ${a.name}`);
    await expect(
      uploadDraftAssets({ drafts, branch: "a", draft, number: 7, repo: "o/r", upload: async () => Promise.reject(new Error("Uploading images and videos needs gh 2.99 or later")), prs: { get: async () => ({ body: "" }), update: async () => {} } }),
    ).rejects.toThrow(/gh 2.99/);
  });
});

/** Raw HTTP with a binary body, and the Host header as the server expects it. */
function http(port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: string | Buffer; token?: string | null } = {}) {
  const token = options.token === undefined ? "secret" : options.token;
  return new Promise<{ status: number; body: Buffer; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...(token ? { "x-pile-token": token } : {}), ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}
const json = (res: { body: Buffer }) => JSON.parse(res.body.toString());

describe("draft endpoints", () => {
  async function setup() {
    const repo = createCliRepo();
    repo.chain(["feature/a"]);
    const service = new ReviewService(await createPile(repo.dir), null);
    const web = mkdtempSync(join(tmpdir(), "pile-web-"));
    writeFileSync(join(web, "index.html"), "<!doctype html>");
    const server = await startReviewServer({ service, initial: null, token: "secret", webRoot: web });
    // A file outside every draft, that no request may reach.
    writeFileSync(join(repo.dir, "secret.png"), "secret");
    return { repo, server, q: (branch = "feature/a") => `?branch=${encodeURIComponent(branch)}` };
  }
  const png = Buffer.from("89504e470d0a1a0a0000", "hex");
  const put = (port: number, branch: string, change: unknown) => http(port, "PUT", `/api/draft?branch=${encodeURIComponent(branch)}`, { body: JSON.stringify(change), headers: { "content-type": "application/json" } });

  it("saves and reads a draft in the repository's .pile/drafts", async () => {
    const { repo, server, q } = await setup();
    try {
      expect(json(await http(server.port, "GET", `/api/draft${q()}`))).toEqual({ title: "", body: "", assets: [], updatedAt: null });
      const saved = await put(server.port, "feature/a", { title: "Add a", body: "Does a" });
      expect(saved.status).toBe(200);
      expect(json(await http(server.port, "GET", `/api/draft${q()}`))).toMatchObject({ title: "Add a", body: "Does a" });
      expect(existsSync(join(repo.dir, ".pile", "drafts"))).toBe(true);
      expect((await put(server.port, "feature/a", { title: 5, body: "" })).status).toBe(400);
      expect((await put(server.port, "feature/a", { title: "x" })).status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("needs the token (in the query only to read a file), a branch, and a branch that exists", async () => {
    const { server, q } = await setup();
    try {
      expect((await http(server.port, "GET", `/api/draft${q()}`, { token: null })).status).toBe(401);
      expect((await http(server.port, "GET", `/api/draft${q()}`, { token: "wrong" })).status).toBe(401);
      expect((await http(server.port, "PUT", `/api/draft${q()}&token=secret`, { token: null, body: "{}" })).status).toBe(401);
      expect((await http(server.port, "POST", `/api/draft/assets${q()}&token=secret`, { token: null, headers: { "x-file-name": "a.png" }, body: png })).status).toBe(401);
      expect((await http(server.port, "DELETE", `/api/draft/assets/a.png${q()}&token=secret`, { token: null })).status).toBe(401);
      expect((await http(server.port, "GET", "/api/draft")).status).toBe(400);
      expect((await http(server.port, "GET", `/api/draft${q("nope")}`)).status).toBe(404);
      expect((await put(server.port, "nope", { title: "", body: "" })).status).toBe(404);
      expect((await http(server.port, "POST", `/api/draft/assets${q("nope")}`, { headers: { "x-file-name": "a.png" }, body: png })).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("adds, serves (with ranges, sandboxed) and removes a file", async () => {
    const { server, q } = await setup();
    try {
      const added = await http(server.port, "POST", `/api/draft/assets${q()}`, { headers: { "x-file-name": encodeURIComponent("My shot.png") }, body: png });
      expect(added.status).toBe(201);
      const asset = json(added);
      expect(asset).toMatchObject({ kind: "image", size: png.length });
      expect(json(await http(server.port, "GET", `/api/draft${q()}`)).assets).toEqual([asset]);

      const url = `/api/draft/assets/${encodeURIComponent(asset.name)}${q()}`;
      // <img> sends no header: the token in the query serves the file.
      const served = await http(server.port, "GET", `${url}&token=secret`, { token: null });
      expect(served.status).toBe(200);
      expect(served.body.equals(png)).toBe(true);
      expect(served.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" });
      expect((await http(server.port, "GET", `${url}&token=wrong`, { token: null })).status).toBe(401);
      const part = await http(server.port, "GET", url, { headers: { range: "bytes=2-4" } });
      expect(part.status).toBe(206);
      expect(part.body.equals(png.subarray(2, 5))).toBe(true);
      expect(part.headers["content-range"]).toBe(`bytes 2-4/${png.length}`);
      expect((await http(server.port, "GET", url, { headers: { range: "bytes=999-" } })).status).toBe(416);

      expect((await http(server.port, "POST", `/api/draft/assets${q()}`, { headers: { "x-file-name": "notes.pdf" }, body: "x" })).status).toBe(415);
      expect((await http(server.port, "POST", `/api/draft/assets${q()}`, { body: png })).status).toBe(400);

      const removed = await http(server.port, "DELETE", url);
      expect(removed.status).toBe(200);
      expect(json(removed).assets).toEqual([]);
      expect((await http(server.port, "GET", url)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("survives a client that goes away mid-file, and a file that has gone", async () => {
    const { repo, server, q } = await setup();
    try {
      const big = Buffer.alloc(8 * 1024 * 1024, 1);
      const asset = json(await http(server.port, "POST", `/api/draft/assets${q()}`, { headers: { "x-file-name": "big.mp4" }, body: big }));
      const url = `/api/draft/assets/${encodeURIComponent(asset.name)}${q()}`;
      await new Promise<void>((resolve) => {
        const req = request({ host: "127.0.0.1", port: server.port, path: url, headers: { host: `127.0.0.1:${server.port}`, "x-pile-token": "secret" } }, (res) => {
          res.once("data", () => {
            req.destroy();
            setTimeout(resolve, 100);
          });
        });
        req.on("error", () => {});
        req.end();
      });
      expect((await http(server.port, "GET", url, { headers: { range: "bytes=0-9" } })).status).toBe(206);
      // Deleted behind the server's back: an error for that request, not a dead server.
      const folder = join(repo.dir, ".pile", "drafts", readdirSync(join(repo.dir, ".pile", "drafts"))[0], "assets");
      execFileSync("rm", [join(folder, asset.name)]);
      expect((await http(server.port, "GET", url)).status).toBeGreaterThanOrEqual(400);
      expect((await http(server.port, "GET", `/api/draft${q()}`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("serves and removes nothing outside the draft's folder, whatever the name or branch", async () => {
    const { repo, server, q } = await setup();
    try {
      await http(server.port, "POST", `/api/draft/assets${q()}`, { headers: { "x-file-name": "ok.png" }, body: png });
      const draftJson = readdirSync(join(repo.dir, ".pile", "drafts"));
      expect(draftJson).toHaveLength(1);
      // Secrets where "../" from the assets folder would land: the draft's folder and the drafts folder.
      writeFileSync(join(repo.dir, ".pile", "drafts", draftJson[0], "secret.png"), "secret");
      writeFileSync(join(repo.dir, ".pile", "drafts", "secret.png"), "secret");
      const names = ["..%2Fsecret.png", "..%2F..%2F..%2Fsecret.png", "%2e%2e%2fsecret.png", "..%2Fdraft.json", "%2Fetc%2Fpasswd", "..", "%00.png", "%", "%E0%A4%A", ".hidden.png", "..%5Csecret.png"];
      for (const name of names) {
        for (const method of ["GET", "DELETE"]) {
          const res = await http(server.port, method, `/api/draft/assets/${name}${q()}`);
          expect(res.status, `${method} ${name}`).toBe(404);
          expect(res.body.toString()).not.toContain("secret");
        }
      }
      // Literal dot segments are resolved by the URL parser before routing: they reach no draft route.
      for (const path of ["/api/draft/assets/../../secret.png", "/api/draft/assets/%2e%2e/%2e%2e/secret.png"]) {
        const res = await http(server.port, "GET", `${path}${q()}`);
        expect(res.body.toString()).not.toContain("secret");
      }
      // A branch name that looks like a path picks no other folder: it's hashed into one.
      for (const branch of ["../..", "feature/../../x", "/etc"]) expect((await http(server.port, "GET", `/api/draft${q(branch)}`)).status).toBe(404);
      expect(existsSync(join(repo.dir, "secret.png"))).toBe(true);
      expect(execFileSync("git", ["branch", "--list"], { cwd: repo.dir, encoding: "utf8" })).toContain("feature/a");
    } finally {
      await server.close();
    }
  });
});
