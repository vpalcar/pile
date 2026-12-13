import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createPile } from "@pile/core";
import { startReviewServer } from "../src/review/server.js";
import { ReviewService } from "../src/review/service.js";
import { chooseContent, isUploadOf, leftLocal, usedAssets, videoLabels, withoutAssets } from "../src/utils/draft-submit.js";
import { finishDraft, finishQueuedDraft, resumeDraft, uploadDraftAssets } from "../src/utils/draft-upload.js";
import { DraftStore, type Draft } from "../src/utils/drafts.js";
import { createCliRepo } from "./helpers.js";

const upload = (bytes: number | Buffer) => Readable.from([typeof bytes === "number" ? Buffer.alloc(bytes) : bytes]) as never;
const store = () => new DraftStore(mkdtempSync(join(tmpdir(), "pile-drafts-")));

describe("DraftStore", () => {
  it("keeps a title and body per branch, and nothing for a branch without a draft", () => {
    const drafts = store();
    expect(drafts.get("feature/a")).toEqual({ title: "", body: "", assets: [], updatedAt: null, rev: "", saveIds: [] });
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
    // Half in: not one of the draft's files yet.
    await new Promise((r) => setTimeout(r, 20));
    expect(drafts.get("a").assets).toEqual([]);
    expect(readdirSync(join(drafts.folder("a"), "assets"))).toHaveLength(1);
    cut.destroy(new Error("socket hang up"));
    await expect(pending).rejects.toThrow();
    expect(drafts.get("a").assets).toEqual([]);
    expect(readdirSync(join(drafts.folder("a"), "assets"))).toEqual([]);
  });

  it("refuses a save over a version the editor hasn't seen (another tab's), and takes one that follows it", () => {
    const drafts = store();
    const first = drafts.save("a", { title: "t", body: "from tab 1", base: "" });
    expect(first.rev).toMatch(/^[0-9a-z]+-[0-9a-f]{8}$/);
    // Tab 2 loaded that rev and saved; tab 1 still thinks it's at it.
    const second = drafts.save("a", { title: "t", body: "from tab 2", base: first.rev });
    expect(second.rev).not.toBe(first.rev);
    expect(() => drafts.save("a", { title: "t", body: "from tab 1, again", base: first.rev })).toThrow(expect.objectContaining({ status: 409, code: "DRAFT_CHANGED" }));
    expect(drafts.get("a").body).toBe("from tab 2");
    // Saving what's already there isn't a conflict; nor is a save without a base (the CLI's).
    expect(drafts.save("a", { title: "t", body: "from tab 2", base: first.rev }).body).toBe("from tab 2");
    const last = drafts.save("a", { title: "t", body: "anything" });
    expect(() => drafts.save("a", { title: "t", body: "x", base: 4 })).toThrow(/base/);
    // A save's id is kept with its text (a tab closing tells from it whether its last save landed).
    expect(drafts.save("a", { title: "t", body: "with id", id: "k3-abc_1" }).saveIds.at(-1)).toBe("k3-abc_1");
    expect(drafts.save("a", { title: "t", body: "later", id: "k3-abc_2" }).saveIds.slice(-2)).toEqual(["k3-abc_1", "k3-abc_2"]);
    expect(() => drafts.save("a", { title: "t", body: "x", id: "../x" })).toThrow(/id/);
    // A draft deleted since (its PR was opened) takes a late save: nothing is overwritten...
    drafts.remove("a");
    const late = drafts.save("a", { title: "t", body: "typed after submit, tab 1", base: last.rev });
    expect(late.body).toBe("typed after submit, tab 1");
    // ...but a second tab from before the delete, holding the same old rev, can't overwrite that.
    expect(() => drafts.save("a", { title: "t", body: "typed after submit, tab 2", base: last.rev })).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("is removed only while it's still the version the PR was made from", async () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "b" });
    const seen = drafts.get("a");
    drafts.save("a", { title: "t", body: "b, and more typed during submit" });
    expect(drafts.removeIfUnchanged("a", seen)).toBe(false);
    expect(drafts.get("a").body).toBe("b, and more typed during submit");
    const again = drafts.get("a");
    await drafts.addAsset("a", "late.png", upload(1));
    expect(drafts.removeIfUnchanged("a", again)).toBe(false);
    // A file still going up (not listed yet) keeps it too.
    const slow = new PassThrough();
    const pending = drafts.addAsset("a", "slow.mp4", slow as never);
    expect(drafts.removeIfUnchanged("a", drafts.get("a"))).toBe(false);
    slow.end(Buffer.alloc(5));
    const clip = await pending;
    expect(drafts.get("a").assets.map((f) => f.name)).toContain(clip.name);
    // One left by a server that stopped mid-upload, quiet for minutes, doesn't keep it for good.
    const stale = join(drafts.folder("a"), "assets", ".gone-123456.mp4.part");
    writeFileSync(stale, "half");
    expect(drafts.uploading("a")).toBe(true);
    utimesSync(stale, new Date(Date.now() - 5 * 60_000), new Date(Date.now() - 5 * 60_000));
    expect(drafts.uploading("a")).toBe(false);
    expect(drafts.removeIfUnchanged("a", drafts.get("a"))).toBe(true);
    expect(existsSync(drafts.folder("a"))).toBe(false);
  });

  it("keeps a save that lands while it's being removed (another process), with the draft's files", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(3));
    drafts.save("a", { title: "t", body: "b" });
    const seen = drafts.get("a");
    // Unchanged when moved aside, then the editor's autosave lands: it starts the folder again,
    // isn't on the PR, so the draft is kept (and reported so), with its files.
    expect(drafts.removeIfUnchanged("a", seen, () => drafts.save("a", { title: "t", body: "typed as it went" }))).toBe(false);
    expect(drafts.get("a").body).toBe("typed as it went");
    expect(drafts.get("a").assets.map((f) => f.name)).toEqual([shot.name]);
    // Changed before it was moved: put back whole.
    const again = drafts.get("a");
    drafts.save("a", { title: "t", body: "more" });
    expect(drafts.removeIfUnchanged("a", again)).toBe(false);
    expect(drafts.get("a").body).toBe("more");
    // Changed, and a save after the move too: the newer text stays, the files come back beside it.
    await drafts.addAsset("a", "late.png", upload(2));
    const before = drafts.get("a");
    drafts.save("a", { title: "t", body: "changed" });
    expect(drafts.removeIfUnchanged("a", before, () => drafts.save("a", { title: "t", body: "newest" }))).toBe(false);
    expect(drafts.get("a").body).toBe("newest");
    expect(drafts.get("a").assets.map((f) => f.name).sort()).toEqual(before.assets.map((f) => f.name).sort());
    expect(readdirSync(drafts.dir).filter((n) => n.includes(".removing-"))).toEqual([]);
    void shot;
  });

  it("keeps the text when the folder is started again by a file going up, not a save, during the delete", async () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "seen" });
    const seen = drafts.get("a");
    drafts.save("a", { title: "t", body: "typed during submit" });
    expect(drafts.removeIfUnchanged("a", seen, () => mkdirSync(join(drafts.folder("a"), "assets"), { recursive: true }))).toBe(false);
    expect(drafts.get("a").body).toBe("typed during submit");
  });

  it("refuses a stale tab's save over a draft moved aside to be deleted", () => {
    const drafts = store();
    const first = drafts.save("a", { title: "t", body: "one" });
    drafts.save("a", { title: "t", body: "two" });
    const seen = drafts.get("a");
    let refused: unknown = null;
    let read = "";
    drafts.removeIfUnchanged("a", { ...seen, body: "not it" }, () => {
      // (The page reading it meanwhile sees it, not an empty draft.)
      read = drafts.current("a").body;
      try {
        drafts.save("a", { title: "t", body: "stale tab", base: first.rev });
      } catch (error) {
        refused = error;
      }
    });
    expect(refused).toMatchObject({ status: 409 });
    expect(read).toBe("two");
    expect(drafts.get("a").body).toBe("two");
  });

  it("says a file finishing while the draft is moved aside to be deleted didn't go in", async () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "b" });
    const slow = new PassThrough();
    const pending = drafts.addAsset("a", "clip.mp4", slow as never);
    await new Promise((r) => setTimeout(r, 10));
    const aside = `${drafts.folder("a")}.removing-test`;
    renameSync(drafts.folder("a"), aside);
    slow.end(Buffer.alloc(4));
    await expect(pending).rejects.toMatchObject({ status: 409, code: "DRAFT_MOVED" });
    // (Its partial, moved with the folder, is gone too: not taken for an upload going on.)
    expect(readdirSync(join(aside, "assets"))).toEqual([]);
    // (Nothing at the old place; the partial went with the folder, deleted or put back with it.)
    expect(existsSync(drafts.folder("a"))).toBe(false);
  });

  it("brings back a draft a submit left moved aside long ago, and doesn't check saves against it", () => {
    const drafts = store();
    const first = drafts.save("a", { title: "t", body: "kept" });
    // A submit killed between moving the folder aside and deleting it, minutes ago.
    const aside = `${drafts.folder("a")}.removing-dead`;
    renameSync(drafts.folder("a"), aside);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(aside, old, old);
    expect(drafts.get("a").body).toBe("kept");
    expect(existsSync(aside)).toBe(false);
    expect(drafts.save("a", { title: "t", body: "saves again", base: first.rev }).body).toBe("saves again");
  });

  it("isn't taken for one a killed submit left, while it's being removed, however old the draft", () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "old draft" });
    const long = new Date(Date.now() - 10 * 60_000);
    utimesSync(drafts.folder("a"), long, long);
    const seen = drafts.get("a");
    // (The page reads the draft while it's aside: it must not be put back.)
    expect(drafts.removeIfUnchanged("a", seen, () => void drafts.get("a"))).toBe(true);
    expect(existsSync(drafts.folder("a"))).toBe(false);
  });

  it("brings back what a killed submit left aside beside a draft started again since", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(3));
    drafts.save("a", { title: "t", body: `![s](./${shot.name})` });
    const aside = `${drafts.folder("a")}.removing-dead`;
    renameSync(drafts.folder("a"), aside);
    // Typed again within the window: a new folder, holding only the text.
    drafts.save("a", { title: "t", body: `![s](./${shot.name}) and more` });
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(aside, old, old);
    const now = drafts.get("a");
    expect(now.body).toMatch(/and more$/);
    expect(now.assets.map((f) => f.name)).toEqual([shot.name]);
    expect(existsSync(aside)).toBe(false);
  });

  it("keeps the draft when the folder moved aside can't be stamped", () => {
    class Unstampable extends DraftStore {
      protected override stamp(): void {
        throw new Error("EPERM");
      }
    }
    const drafts = new Unstampable(mkdtempSync(join(tmpdir(), "pile-drafts-")));
    drafts.save("a", { title: "t", body: "b" });
    expect(drafts.removeIfUnchanged("a", drafts.get("a"))).toBe(false);
    expect(drafts.get("a").body).toBe("b");
  });

  it("notes the PR it was opened as, until the draft goes", () => {
    const drafts = store();
    drafts.save("a", { title: "t", body: "b" });
    expect(drafts.submitted("a")).toBeNull();
    drafts.markSubmitted("a", { pr: 12, body: "b without files" });
    expect(drafts.submitted("a")).toEqual({ pr: 12, body: "b without files" });
    // (Not one of the draft's files.)
    expect(drafts.get("a").assets).toEqual([]);
    drafts.remove("a");
    expect(drafts.submitted("a")).toBeNull();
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

const draft = (over: Partial<Draft> = {}): Draft => ({ title: "", body: "", assets: [], updatedAt: null, rev: "", saveIds: [], ...over });
const shot = { name: "shot-a1b2c3.png", kind: "image" as const, size: 1 };
const clip = { name: "demo-d4e5f6.mp4", kind: "video" as const, size: 1 };

describe("what a new PR says (chooseContent)", () => {
  const base = { template: "## Template", fallbackTitle: "add a" };

  it("takes the draft over the defaults", () => {
    expect(chooseContent({ ...base, draft: draft({ title: "Add a", body: "From the draft" }) })).toEqual({ title: "Add a", titleFrom: "draft", body: "From the draft", bodyFrom: "draft" });
  });

  it("falls back to the template and the branch's title without a draft, or with a blank one", () => {
    expect(chooseContent({ ...base, draft: null })).toEqual({ title: "add a", titleFrom: "default", body: "## Template", bodyFrom: "template" });
    expect(chooseContent({ ...base, draft: draft({ title: "  ", body: "\n" }) })).toEqual({ title: "add a", titleFrom: "default", body: "## Template", bodyFrom: "template" });
    // A title alone is still used.
    expect(chooseContent({ ...base, draft: draft({ title: "Only a title" }) })).toEqual({ title: "Only a title", titleFrom: "draft", body: "## Template", bodyFrom: "template" });
  });

  it("says where a draft with a title but no body left the body", () => {
    expect(chooseContent({ ...base, draft: draft({ title: "T" }) }).bodyFrom).toBe("template");
    expect(chooseContent({ ...base, draft: null, bodyFlag: "x" }).bodyFrom).toBe("flag");
  });

  it("lets --title and --body win, and says where the body came from", () => {
    const d = draft({ title: "Add a", body: "From the draft" });
    expect(chooseContent({ ...base, draft: d, titleFlag: "Flag title", bodyFlag: "Flag body" })).toEqual({ title: "Flag title", titleFrom: "flag", body: "Flag body", bodyFrom: "flag" });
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

  it("reads the PR again while GitHub still answers with the description from before the upload", async () => {
    const { drafts, draft } = await withFiles();
    const before = "intro without the files";
    const after = "![the shot](https://github.com/user-attachments/assets/1)\n\n[demo](https://github.com/user-attachments/assets/2)\n";
    let reads = 0;
    let remote = after;
    const waits: number[] = [];
    await uploadDraftAssets({
      drafts,
      branch: "a",
      draft,
      number: 7,
      repo: "o/r",
      previous: before,
      wait: async (ms) => void waits.push(ms),
      upload: async () => "",
      // (Two stale reads, then the edit shows.)
      prs: { get: async () => ({ body: ++reads <= 2 ? before : remote }), update: async ({ body }) => void (remote = body!) },
    });
    expect(reads).toBe(3);
    expect(waits).toEqual([1000, 2000]);
    // The video fix went onto the new description, not the stale one.
    expect(remote).toBe("![the shot](https://github.com/user-attachments/assets/1)\n\nhttps://github.com/user-attachments/assets/2\n");
    // Never caught up: an error (the draft is kept), not a fix written over the upload.
    const updates: unknown[] = [];
    await expect(
      uploadDraftAssets({ drafts, branch: "a", draft, number: 7, repo: "o/r", previous: before, wait: async () => {}, upload: async () => "", prs: { get: async () => ({ body: before }), update: async (c) => void updates.push(c) } }),
    ).rejects.toThrow(/doesn't show the uploaded files/);
    expect(updates).toEqual([]);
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

describe("finishDraft (what becomes of a draft once its PR exists)", () => {
  const remote = () => {
    const pr = { title: "", body: "" };
    const calls: string[] = [];
    return {
      pr,
      calls,
      prs: {
        get: async () => ({ body: pr.body }),
        update: async (c: { body?: string; title?: string }) => {
          calls.push(`update ${JSON.stringify(c)}`);
          if (c.body !== undefined) pr.body = c.body;
          if (c.title !== undefined) pr.title = c.title;
        },
      },
      // gh's rewrite: every ./name becomes an uploaded URL (a video, a link).
      upload: async (o: { body: string; files: Array<{ name: string }> }) => {
        calls.push(`gh ${o.files.map((f) => f.name).join(",")}`);
        pr.body = o.files.reduce((b, f, i) => b.replace(`(./${f.name})`, `(https://github.com/user-attachments/assets/${i})`), o.body).replace(/!\[([^\]]*)\]\((https:[^)]+)\)(?=\n|$)/g, (m, l, u) => (/\.(mp4)/.test(m) ? `[${l}](${u})` : m));
        return "";
      },
    };
  };
  const run = async (setup: (drafts: DraftStore) => Promise<{ content: Parameters<typeof chooseContent>[0] }>, gh?: (r: ReturnType<typeof remote>) => typeof r.upload) => {
    const drafts = store();
    const { content: choice } = await setup(drafts);
    const seen = drafts.get("a");
    const content = chooseContent({ ...choice, draft: seen });
    const r = remote();
    const used = usedAssets(content.body, seen.assets);
    Object.assign(r.pr, { title: content.title, body: withoutAssets(content.body, used) });
    // (As pile submit does, once it has opened the PR.)
    if (content.bodyFrom === "draft") drafts.markSubmitted("a", { pr: 9, body: r.pr.body });
    const outcome = await finishDraft({ drafts, branch: "a", seen, content, posted: { ...r.pr }, number: 9, repo: "o/r", prs: r.prs, upload: (gh ? gh(r) : r.upload) as never });
    return { drafts, outcome, r, exists: existsSync(drafts.folder("a")) };
  };
  const base = { template: "## Template", fallbackTitle: "a", draft: null };

  it("deletes a draft once the PR has its title, its text and every file", async () => {
    const { outcome, r, exists } = await run(async (d) => {
      const shot = await d.addAsset("a", "shot.png", upload(2));
      d.save("a", { title: "T", body: `See ![shot](./${shot.name})` });
      return { content: base };
    });
    expect(outcome).toEqual({ used: true });
    expect(exists).toBe(false);
    expect(r.pr.body).toMatch(/^See !\[shot\]\(https:\/\/github.com\/user-attachments\/assets\/0\)$/);
  });

  it("keeps it, saying why, when a file isn't in the description", async () => {
    const { outcome, exists } = await run(async (d) => {
      await d.addAsset("a", "orphan.png", upload(2));
      d.save("a", { title: "T", body: "text only" });
      return { content: base };
    });
    expect(outcome.kept).toMatch(/orphan-[0-9a-f]{6}\.png isn't in its description/);
    expect(exists).toBe(true);
  });

  it("keeps it when --title or --body replaced part of it, but still uploads the files the PR shows", async () => {
    const title = await run(async (d) => {
      const shot = await d.addAsset("a", "shot.png", upload(2));
      d.save("a", { title: "Draft title", body: `![s](./${shot.name})` });
      return { content: { ...base, titleFlag: "Flag title" } };
    });
    expect(title.outcome.kept).toMatch(/--title was given/);
    expect(title.r.calls.some((c) => c.startsWith("gh "))).toBe(true);
    expect(title.exists).toBe(true);
    // The files are on the PR: a later submit has nothing to finish.
    expect(title.drafts.submitted("a")).toBeNull();
    const body = await run(async (d) => {
      d.save("a", { title: "Draft title", body: "draft body" });
      return { content: { ...base, bodyFlag: "flag body" } };
    });
    expect(body.outcome).toMatchObject({ used: true, kept: expect.stringMatching(/--body was given/) });
    expect(body.r.calls).toEqual([]);
    expect(body.exists).toBe(true);
    // --title the same as the draft's: nothing of the draft is lost.
    const same = await run(async (d) => {
      d.save("a", { title: "Same", body: "b" });
      return { content: { ...base, titleFlag: "Same" } };
    });
    expect(same.outcome).toEqual({ used: true });
  });

  it("deletes a title-only draft (the PR has the template), and keeps one whose files had no description to go in", async () => {
    const only = await run(async (d) => {
      d.save("a", { title: "Just a title", body: "" });
      return { content: base };
    });
    expect(only.outcome).toEqual({ used: true });
    expect(only.r.pr).toEqual({ title: "Just a title", body: "## Template" });
    const files = await run(async (d) => {
      await d.addAsset("a", "x.png", upload(1));
      d.save("a", { title: "T", body: "" });
      return { content: base };
    });
    expect(files.outcome.kept).toMatch(/description was empty/);
  });

  it("keeps it, with gh's reason, when the upload fails; the PR stays without the files", async () => {
    const { outcome, exists, r, drafts } = await run(
      async (d) => {
        const clip = await d.addAsset("a", "clip.mp4", upload(2));
        d.save("a", { title: "T", body: `Demo:\n\n![clip](./${clip.name})\n` });
        return { content: base };
      },
      () => async () => {
        throw new Error("Uploading images and videos needs the GitHub CLI");
      },
    );
    expect(outcome.kept).toMatch(/^Uploading images and videos needs the GitHub CLI\. The PR is open without its file; the draft is kept in .*`pile submit` tries again\.$/);
    expect(exists).toBe(true);
    expect(r.pr.body).toBe("Demo:\n\n");
    // Noted, for the next submit to finish.
    expect(drafts.submitted("a")).toMatchObject({ pr: 9, body: "Demo:\n\n" });
  });

  it("keeps it when the editor saved while the PR was being opened", async () => {
    let into: DraftStore | null = null;
    const typed = await run(
      async (d) => {
        into = d;
        const shot = await d.addAsset("a", "shot.png", upload(2));
        d.save("a", { title: "T", body: `![s](./${shot.name})` });
        return { content: base };
      },
      (r) => async (o) => {
        // (The editor autosaves while gh is uploading.)
        into!.save("a", { title: "T", body: `${into!.get("a").body}\n\nand one more line` });
        return r.upload(o);
      },
    );
    expect(typed.outcome.kept).toMatch(/changed while the PR was being opened/);
    expect(typed.drafts.get("a").body).toMatch(/and one more line$/);
  });
});

describe("resumeDraft (a later pile submit, after the files didn't all go up)", () => {
  const setup = async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "T", body: `Look ![s](./${shot.name})` });
    drafts.markSubmitted("a", { pr: 4, body: "Look " });
    const seen = drafts.get("a");
    return { drafts, seen, content: chooseContent({ draft: seen, template: "", fallbackTitle: "a" }) };
  };

  it("finishes the PR pile opened, then deletes the draft", async () => {
    const { drafts, seen, content } = await setup();
    let body = "Look ";
    const outcome = await resumeDraft({
      drafts,
      branch: "a",
      seen,
      content,
      pr: { number: 4, title: "T", body },
      repo: "o/r",
      prs: { get: async () => ({ body }), update: async () => {} },
      upload: async (o) => ((body = o.body.replace(/\(\.\/[^)]+\)/, "(https://github.com/user-attachments/assets/1)")), ""),
    });
    expect(outcome).toEqual({ used: true });
    expect(body).toBe("Look ![s](https://github.com/user-attachments/assets/1)");
    expect(drafts.exists("a")).toBe(false);
  });

  it("after gh uploaded the files but the read back failed, finishes from GitHub's rewrite instead of calling it an edit", async () => {
    const { drafts, seen, content } = await setup();
    const uploaded = "Look [s](https://github.com/user-attachments/assets/1)";
    // The first submit: gh uploads, then GitHub keeps answering with the old description.
    const first = await finishDraft({
      drafts, branch: "a", seen, content, posted: { title: "T", body: "Look " }, number: 4, repo: "o/r",
      prs: { get: async () => ({ body: "Look " }), update: async () => {} },
      upload: async () => "",
      wait: async () => {},
    } as never);
    expect(first.kept).toMatch(/doesn't show the uploaded files/);
    expect(drafts.submitted("a")).toMatchObject({ pr: 4, uploaded: true, sent: seen.body });
    // The next submit: the PR has gh's rewrite; nothing is uploaded again, and the draft goes.
    let gh = 0;
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content, pr: { number: 4, title: "T", body: uploaded }, repo: "o/r",
      prs: { get: async () => ({ body: uploaded }), update: async () => {} },
      upload: async () => (gh++, ""),
    });
    expect(outcome).toEqual({ used: true });
    expect(gh).toBe(0);
    expect(drafts.exists("a")).toBe(false);
  });

  it("takes gh's rewrite as an upload that went through, though pile was cut off before noting it", async () => {
    const { drafts, seen, content } = await setup();
    const name = seen.assets[0].name;
    expect(isUploadOf("Look ![s](https://github.com/user-attachments/assets/9)", seen.body, seen.assets)).toBe(true);
    expect(isUploadOf("Look [s](https://github.com/user-attachments/assets/9)", `Look ![s](./${name})`, seen.assets)).toBe(true);
    expect(isUploadOf("Look ![s](https://github.com/user-attachments/assets/9) and more", seen.body, seen.assets)).toBe(false);
    expect(isUploadOf("Look (edited)", seen.body, seen.assets)).toBe(false);
    // (A GitHub asset the draft already linked to stays as it is on both sides.)
    const old = "![old](https://github.com/user-attachments/assets/abc) ";
    expect(isUploadOf(`${old}Look ![s](https://github.com/user-attachments/assets/9)`, `${old}${seen.body}`, seen.assets)).toBe(true);
    const rewritten = "Look ![s](https://github.com/user-attachments/assets/9)";
    let gh = 0;
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content, pr: { number: 4, title: "T", body: rewritten }, repo: "o/r",
      prs: { get: async () => ({ body: rewritten }), update: async () => {} },
      upload: async () => (gh++, ""),
    });
    expect(outcome).toEqual({ used: true });
    expect(gh).toBe(0);
  });

  it("counts the draft's title as spent when the PR was opened with it and renamed on GitHub since", async () => {
    const { drafts, seen, content } = await setup();
    drafts.markSubmitted("a", { pr: 4, body: "Look ", title: "T" });
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content: { ...content, title: "T", titleFrom: "draft" },
      pr: { number: 4, title: "T (v2)", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "Look ![s](https://github.com/user-attachments/assets/1)" }), update: async () => {} },
      upload: async () => "",
    });
    expect(outcome).toEqual({ used: true });
    expect(drafts.exists("a")).toBe(false);
  });

  it("notes its own title change, so a later resume doesn't take it for one made on GitHub", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "B", body: `Hi ![s](./${shot.name})` });
    // Queued as "A"; the replay renames it "B", then gh fails.
    const first = await finishQueuedDraft({
      drafts, payload: { branch: "a", title: "A", body: "Hi ", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } },
      pr: { number: 5, title: "A", body: "Hi " }, repo: "o/r",
      prs: { get: async () => ({ body: "Hi " }), update: async () => {} },
      upload: async () => Promise.reject(new Error("gh failed")),
    });
    expect(first?.outcome.kept).toMatch(/gh failed/);
    expect(drafts.submitted("a")?.title).toBe("B");
    // Renamed again in the draft: the next submit puts "C" on the PR.
    drafts.save("a", { title: "C", body: `Hi ![s](./${shot.name})` });
    const seen = drafts.get("a");
    const updates: unknown[] = [];
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content: chooseContent({ draft: seen, template: "", fallbackTitle: "a" }), pr: { number: 5, title: "B", body: "Hi " }, repo: "o/r",
      prs: { get: async () => ({ body: "Hi ![s](https://github.com/user-attachments/assets/1)" }), update: async (c) => void updates.push(c) },
      upload: async () => "",
    });
    expect(updates).toContainEqual({ number: 5, title: "C" });
    expect(outcome).toEqual({ used: true });
  });

  it("finishes with the draft's own title when --title is given on a resume (it isn't applied there)", async () => {
    const { drafts, seen } = await setup();
    drafts.markSubmitted("a", { pr: 4, body: "Look ", title: "Old" });
    drafts.save("a", { title: "New", body: seen.body });
    const now = drafts.get("a");
    const updates: unknown[] = [];
    const outcome = await resumeDraft({
      drafts, branch: "a", seen: now, content: chooseContent({ draft: now, titleFlag: "Flag", template: "", fallbackTitle: "a" }),
      pr: { number: 4, title: "Old", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "Look ![s](https://github.com/user-attachments/assets/1)" }), update: async (c) => void updates.push(c) },
      upload: async () => "",
    });
    expect(updates).toContainEqual({ number: 4, title: "New" });
    expect(outcome).toEqual({ used: true });
  });

  it("leaves a title the PR was opened with from --title, when a later submit finishes it", async () => {
    const { drafts, seen, content } = await setup();
    drafts.markSubmitted("a", { pr: 4, body: "Look ", title: "Fix X", titleByFlag: true });
    const updates: unknown[] = [];
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content, pr: { number: 4, title: "Fix X", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "Look ![s](https://github.com/user-attachments/assets/1)" }), update: async (c) => void updates.push(c) },
      upload: async () => "",
    });
    expect(updates.filter((u) => (u as { title?: string }).title)).toEqual([]);
    // (The draft's own title never went in: it's kept, saying so, as on the first submit.)
    expect(outcome?.kept).toMatch(/--title was given, so its title wasn't used/);
    expect(drafts.exists("a")).toBe(true);
  });

  it("drops its note when the draft's description was emptied since (nothing left to finish)", async () => {
    const { drafts, seen } = await setup();
    drafts.save("a", { title: "T", body: "" });
    const now = drafts.get("a");
    const outcome = await resumeDraft({
      drafts, branch: "a", seen: now, content: chooseContent({ draft: now, template: "", fallbackTitle: "a" }), pr: { number: 4, title: "T", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async () => {} },
    });
    expect(outcome?.kept).toMatch(/description was empty/);
    expect(drafts.submitted("a")).toBeNull();
    void seen;
  });

  it("keeps its note for a title still to set when the description was emptied since", async () => {
    const { drafts } = await setup();
    drafts.save("a", { title: "Renamed", body: "" });
    const now = drafts.get("a");
    await resumeDraft({
      drafts, branch: "a", seen: now, content: chooseContent({ draft: now, template: "", fallbackTitle: "a" }), pr: { number: 4, title: "T", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async () => Promise.reject(new Error("HTTP 502")) },
    });
    expect(drafts.submitted("a")).toMatchObject({ pr: 4 });
  });

  it("doesn't blame --title for a resumed PR (it isn't applied to it)", async () => {
    const { drafts, seen } = await setup();
    const content = chooseContent({ draft: seen, titleFlag: "Flag", template: "", fallbackTitle: "a" });
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content, pr: { number: 4, title: "T", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "Look ![s](https://github.com/user-attachments/assets/1)" }), update: async () => {} },
      upload: async () => "",
    });
    expect(outcome).toEqual({ used: true });
  });

  it("knows an upload that went through by what gh was handed, though the draft was edited since", async () => {
    const { drafts, seen } = await setup();
    const name = seen.assets[0].name;
    drafts.markSubmitted("a", { pr: 4, body: "Look ", sending: `Look ![s](./${name})` });
    drafts.save("a", { title: "T", body: `Look ![s](./${name}) and an edit` });
    const now = drafts.get("a");
    const outcome = await resumeDraft({
      drafts, branch: "a", seen: now, content: chooseContent({ draft: now, template: "", fallbackTitle: "a" }), pr: { number: 4, title: "T", body: "Look ![s](https://github.com/user-attachments/assets/1)" }, repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async () => {} },
    });
    expect(outcome?.kept).toMatch(/changed after its files went up/);
  });

  it("doesn't put the draft's title back over one changed on GitHub since", async () => {
    const { drafts, seen, content } = await setup();
    drafts.markSubmitted("a", { pr: 4, body: "Look ", title: "T" });
    const updates: unknown[] = [];
    const outcome = await resumeDraft({
      drafts, branch: "a", seen, content: { ...content, title: "Draft title", titleFrom: "draft" },
      pr: { number: 4, title: "Renamed on GitHub", body: "Look " }, repo: "o/r",
      prs: { get: async () => ({ body: "Look ![s](https://github.com/user-attachments/assets/1)" }), update: async (c) => void updates.push(c) },
      upload: async () => "",
    });
    expect(updates.filter((u) => (u as { title?: string }).title)).toEqual([]);
    expect(outcome?.kept).toMatch(/title was changed on GitHub, so the draft's new title wasn't used/);
    expect(drafts.exists("a")).toBe(true);
  });

  it("leaves a PR edited on GitHub since alone, and one that isn't the PR it was opened as", async () => {
    const { drafts, seen, content } = await setup();
    const never = async () => {
      throw new Error("must not touch the PR");
    };
    const deps = { drafts, branch: "a", seen, content, repo: "o/r", prs: { get: never, update: never }, upload: never };
    expect((await resumeDraft({ ...deps, pr: { number: 4, title: "T", body: "Look (edited on GitHub)" } }))?.kept).toMatch(/changed after pile opened it/);
    expect(await resumeDraft({ ...deps, pr: { number: 5, title: "T", body: "Look " } })).toBeNull();
    expect(drafts.exists("a")).toBe(true);
  });
});

describe("a draft step failing on the disk", () => {
  it("keeps the draft and says why, rather than failing the submit", async () => {
    const drafts = store();
    drafts.save("a", { title: "T", body: "text" });
    const seen = drafts.get("a");
    // (The folder can't be moved: a file of that name is in the way.)
    const outcome = await finishDraft({
      drafts: Object.assign(Object.create(Object.getPrototypeOf(drafts)), drafts, { removeIfUnchanged: () => { throw new Error("EACCES: permission denied"); } }),
      branch: "a", seen, content: chooseContent({ draft: seen, template: "", fallbackTitle: "a" }), posted: { title: "T", body: "text" }, number: 1, repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async () => {} },
    });
    expect(outcome).toEqual({ used: false, kept: expect.stringMatching(/^EACCES: permission denied; the draft is kept in /) });
  });
});

describe("finishQueuedDraft (pile sync, once an offline submit's PR is opened)", () => {
  it("brings the PR up to the draft as it is now, uploads its files, then deletes it", async () => {
    const drafts = store();
    drafts.save("a", { title: "Old title", body: "old text" });
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    // Edited after the submit was queued.
    drafts.save("a", { title: "New title", body: `new text ![s](./${shot.name})` });
    const pr = { number: 5, title: "Old title", body: "old text" };
    const updates: unknown[] = [];
    let ghBody = "";
    const done = await finishQueuedDraft({
      drafts,
      payload: { branch: "a", title: "Old title", body: "old text", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } },
      pr,
      repo: "o/r",
      prs: { get: async () => ({ body: ghBody }), update: async (c) => void updates.push(c) },
      upload: async (o) => ((ghBody = o.body.replace(`(./${shot.name})`, "(https://github.com/user-attachments/assets/1)")), ""),
    });
    expect(done).toEqual({ branch: "a", outcome: { used: true } });
    expect(updates).toEqual([{ number: 5, title: "New title" }]);
    expect(ghBody).toBe("new text ![s](https://github.com/user-attachments/assets/1)");
    expect(drafts.exists("a")).toBe(false);
  });

  it("finishes the PR an earlier try of the replay opened, and leaves another open PR alone", async () => {
    const make = async () => {
      const drafts = store();
      const shot = await drafts.addAsset("a", "shot.png", upload(2));
      drafts.save("a", { title: "T", body: `Hi ![s](./${shot.name})` });
      return drafts;
    };
    const payload = { branch: "a", title: "T", body: "Hi ", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } };
    let ghBody = "";
    const ours = await make();
    const mine = await finishQueuedDraft({
      drafts: ours, payload, pr: { number: 3, title: "T", body: "Hi ", existed: true }, repo: "o/r",
      prs: { get: async () => ({ body: ghBody }), update: async () => {} },
      upload: async (o) => ((ghBody = o.body.replace(/\(\.\/[^)]+\)/, "(https://github.com/user-attachments/assets/1)")), ""),
    });
    expect(mine?.outcome).toEqual({ used: true });
    expect(ours.exists("a")).toBe(false);
    const theirs = await make();
    const never = async () => {
      throw new Error("must not touch someone's PR");
    };
    const other = await finishQueuedDraft({ drafts: theirs, payload, pr: { number: 3, title: "Someone's", body: "theirs", existed: true }, repo: "o/r", prs: { get: never, update: never }, upload: never });
    expect(other?.outcome.kept).toMatch(/was already open/);
    expect(theirs.exists("a")).toBe(true);
  });

  it("puts a title typed after the queue on the PR for a draft with no description of its own", async () => {
    const drafts = store();
    drafts.save("a", { title: "Fix A properly", body: "" });
    const updates: unknown[] = [];
    const done = await finishQueuedDraft({
      drafts,
      payload: { branch: "a", title: "Fix A", body: "## Template", fromDraft: { titleFrom: "draft", bodyFrom: "template" } },
      pr: { number: 6, title: "Fix A", body: "## Template" },
      repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async (c) => void updates.push(c) },
    });
    expect(updates).toEqual([{ number: 6, title: "Fix A properly" }]);
    expect(done?.outcome).toEqual({ used: true });
  });

  it("picks up pile's own PR from its note when an earlier replay was cut off after renaming it", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "New", body: `Hi ![s](./${shot.name})` });
    // The earlier replay opened #3 as "Old", noted it, renamed it "New", and was cut off before gh.
    drafts.markSubmitted("a", { pr: 3, body: "Hi ", title: "Old" });
    let ghBody = "";
    const done = await finishQueuedDraft({
      drafts,
      payload: { branch: "a", title: "Old", body: "Hi ", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } },
      pr: { number: 3, title: "New", body: "Hi ", existed: true },
      repo: "o/r",
      prs: { get: async () => ({ body: ghBody }), update: async () => {} },
      upload: async (o) => ((ghBody = o.body.replace(/\(\.\/[^)]+\)/, "(https://github.com/user-attachments/assets/1)")), ""),
    });
    expect(done?.outcome).toEqual({ used: true });
    expect(drafts.exists("a")).toBe(false);
  });

  it("still adds the files when the title can't be set, keeps the draft, and notes the PR", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "New", body: `Hi ![s](./${shot.name})` });
    let ghBody = "";
    const done = await finishQueuedDraft({
      drafts, payload: { branch: "a", title: "Old", body: "Hi ", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } },
      pr: { number: 7, title: "Old", body: "Hi " }, repo: "o/r",
      prs: {
        get: async () => ({ body: ghBody }),
        update: async (c) => {
          if (c.title) throw new Error("HTTP 502");
        },
      },
      upload: async (o) => ((ghBody = o.body.replace(/\(\.\/[^)]+\)/, "(https://github.com/user-attachments/assets/1)")), ""),
    });
    expect(ghBody).toMatch(/assets\/1/);
    expect(done?.outcome.kept).toMatch(/title couldn't be set \(HTTP 502\)/);
    expect(drafts.exists("a")).toBe(true);
    // (Noted still: a later submit sets the title.)
    expect(drafts.submitted("a")).toMatchObject({ pr: 7 });
  });

  it("notes a queued PR opened from a title-only draft too (a replay cut off later knows it for pile's)", async () => {
    const drafts = store();
    drafts.save("a", { title: "New", body: "" });
    let during: unknown = null;
    await finishQueuedDraft({
      drafts, payload: { branch: "a", title: "Old", body: "## T", fromDraft: { titleFrom: "draft", bodyFrom: "template" } },
      pr: { number: 8, title: "Old", body: "## T" }, repo: "o/r",
      // (Noted while it's being finished: a replay cut off here knows the PR for pile's.)
      prs: { get: async () => ({ body: "" }), update: async () => ((during = drafts.submitted("a")), Promise.reject(new Error("HTTP 502"))) },
    });
    expect(during).toMatchObject({ pr: 8 });
    // The title is still to set: noted, for a later submit.
    expect(drafts.submitted("a")).toMatchObject({ pr: 8 });
  });

  it("never puts the draft's description over one a queued --body opened the PR with", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "T", body: `Draft text ![s](./${shot.name})` });
    const done = await finishQueuedDraft({
      drafts, payload: { branch: "a", title: "T", body: "Hand-written", fromDraft: { titleFrom: "draft", bodyFrom: "flag" } },
      pr: { number: 9, title: "T", body: "Hand-written" }, repo: "o/r",
      prs: { get: async () => ({ body: "Hand-written" }), update: async () => {} },
    });
    expect(done?.outcome).toMatchObject({ used: true, kept: expect.stringMatching(/--body was given/) });
    expect(drafts.submitted("a")).toBeNull();
    // Even if a cut-off replay had left its note: a later submit doesn't take it for a draft to finish.
    drafts.markSubmitted("a", { pr: 9, body: "Hand-written", title: "T", bodyByFlag: true });
    const seen = drafts.get("a");
    const never = async () => {
      throw new Error("must not touch the PR");
    };
    expect(await resumeDraft({ drafts, branch: "a", seen, content: chooseContent({ draft: seen, template: "", fallbackTitle: "a" }), pr: { number: 9, title: "T", body: "Hand-written" }, repo: "o/r", prs: { get: never, update: never }, upload: never })).toBeNull();
  });

  it("isn't reported used when neither its title nor its description went in", async () => {
    const drafts = store();
    drafts.save("a", { title: "", body: "draft text" });
    const seen = drafts.get("a");
    const outcome = await finishDraft({
      drafts, branch: "a", seen, content: chooseContent({ draft: seen, bodyFlag: "flag text", template: "", fallbackTitle: "a" }),
      posted: { title: "a", body: "flag text" }, number: 1, repo: "o/r", prs: { get: async () => ({ body: "" }), update: async () => {} },
    });
    expect(outcome.used).toBe(false);
  });

  it("leaves alone a queued PR that wasn't made from a draft, and a draft that's gone", async () => {
    const drafts = store();
    const never = async () => {
      throw new Error("no");
    };
    const deps = { drafts, pr: { number: 1, title: "t", body: "b" }, repo: "o/r", prs: { get: never, update: never } };
    expect(await finishQueuedDraft({ ...deps, payload: { branch: "a", title: "t", body: "b" } })).toBeNull();
    expect(await finishQueuedDraft({ ...deps, payload: { branch: "a", title: "t", body: "b", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } } })).toBeNull();
  });

  it("keeps the draft, and notes the PR for the next submit, when the upload fails", async () => {
    const drafts = store();
    const shot = await drafts.addAsset("a", "shot.png", upload(2));
    drafts.save("a", { title: "T", body: `![s](./${shot.name})` });
    const done = await finishQueuedDraft({
      drafts,
      payload: { branch: "a", title: "T", body: "", fromDraft: { titleFrom: "draft", bodyFrom: "draft" } },
      pr: { number: 8, title: "T", body: "" },
      repo: "o/r",
      prs: { get: async () => ({ body: "" }), update: async () => {} },
      upload: async () => Promise.reject(new Error("GitHub didn't take the attachment: connection reset")),
    });
    expect(done?.outcome.kept).toMatch(/connection reset/);
    expect(drafts.submitted("a")).toMatchObject({ pr: 8, body: "", title: "T" });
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
      expect(json(await http(server.port, "GET", `/api/draft${q()}`))).toEqual({ title: "", body: "", assets: [], updatedAt: null, rev: "", saveIds: [] });
      const saved = await put(server.port, "feature/a", { title: "Add a", body: "Does a" });
      expect(saved.status).toBe(200);
      expect(json(await http(server.port, "GET", `/api/draft${q()}`))).toMatchObject({ title: "Add a", body: "Does a" });
      expect(existsSync(join(repo.dir, ".pile", "drafts"))).toBe(true);
      expect((await put(server.port, "feature/a", { title: 5, body: "" })).status).toBe(400);
      expect((await put(server.port, "feature/a", { title: "x" })).status).toBe(400);
      // A tab that saves over another tab's save it hasn't seen gets a 409, and nothing is overwritten.
      const seen = json(saved).rev;
      expect(json(await put(server.port, "feature/a", { title: "Add a", body: "tab 2", base: seen })).rev).not.toBe(seen);
      const stale = await put(server.port, "feature/a", { title: "Add a", body: "tab 1", base: seen });
      expect([stale.status, json(stale).code]).toEqual([409, "DRAFT_CHANGED"]);
      expect(json(await http(server.port, "GET", `/api/draft${q()}`)).body).toBe("tab 2");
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
