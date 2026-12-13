import { ignorePileDir } from "@pile/core";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join, resolve, sep } from "node:path";
import { attachmentName, kindOfName, streamToFile, type AttachmentKind } from "../review/attachments.js";
import { ReviewError } from "../review/errors.js";

/**
 * A pull request prepared before it exists: a title, a markdown body and the images and
 * videos it shows, kept per branch in `.pile/drafts/` (next to the review notes, and
 * likewise local to this clone). `pile submit` turns it into the PR.
 *
 *   .pile/drafts/<branch>-<hash>/draft.json
 *   .pile/drafts/<branch>-<hash>/assets/<name>
 */

export interface DraftAsset {
  /** What the body refers to, as `./name`. */
  name: string;
  kind: AttachmentKind;
  size: number;
}

export interface Draft {
  title: string;
  body: string;
  assets: DraftAsset[];
  /** null for a draft that has only been looked at. */
  updatedAt: string | null;
  /**
   * Which save this is ("" before the first): a save names the one it follows, so two tabs
   * can't overwrite each other unseen. Never reused, even after the draft is deleted and
   * started again, so a tab left open from before can't pass for one that's up to date.
   */
  rev: string;
  /** The ids the editor gave the last saves (newest last): a tab that closed tells from them whether its last save landed. */
  saveIds: string[];
}

/** Left in a draft's folder by `pile submit` while its files go up to a PR it just opened: a later submit picks up from there. */
export interface Submitted {
  pr: number;
  /** The description the PR was opened with (without the files). */
  body: string;
  /** The title it was opened with: one changed on GitHub since isn't put back. */
  title?: string;
  /** That title came from --title: a later finish leaves it be. */
  titleByFlag?: boolean;
  /** The description came from --body: nothing of the draft's is left to put on it. */
  bodyByFlag?: boolean;
  /** gh has put the files up (and rewritten the description): only reading it back is left. */
  uploaded?: boolean;
  /** The draft's description gh was given then (with the files). */
  sent?: string;
  /** The description being handed to gh now (before it's known to have gone up). */
  sending?: string;
}

/** How many save ids a draft remembers (enough for the saves of a few tabs since one closed). */
const SAVE_IDS = 50;

/** A partial upload not written to for this long has stopped (its server went away). */
const STALLED_UPLOAD_MS = 2 * 60_000;

/** File names we create: no separators, no leading dot, so they can't point outside the assets folder. */
const ASSET_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,120}$/;

export class DraftStore {
  readonly dir: string;

  constructor(private readonly repoRoot: string) {
    this.dir = join(repoRoot, ".pile", "drafts");
  }

  /** Makes a folder under .pile/drafts; the first one also keeps .pile out of `git add -A` (a draft can hold a 100 MB video). */
  private make(folder: string): void {
    if (!existsSync(this.dir)) ignorePileDir(this.repoRoot);
    mkdirSync(folder, { recursive: true });
  }

  /** The draft's folder. The hash keeps `a/b` and `a-b` apart; branch names never reach the path as typed. */
  folder(branch: string): string {
    const slug = branch.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60) || "branch";
    return join(this.dir, `${slug}-${createHash("sha1").update(branch).digest("hex").slice(0, 8)}`);
  }

  private assetsDir(branch: string): string {
    return join(this.folder(branch), "assets");
  }

  /** The saved draft, or an empty one when the branch has none. */
  get(branch: string): Draft {
    this.recover(branch);
    return this.readAt(this.folder(branch));
  }

  /** The folders \`pile submit\` moved aside for this branch, with how long ago. */
  private asides(branch: string, now = Date.now()): Array<{ path: string; age: number }> {
    const prefix = `${this.folder(branch).slice(this.dir.length + 1)}.removing-`;
    try {
      return readdirSync(this.dir)
        .filter((name) => name.startsWith(prefix))
        .flatMap((name) => {
          try {
            return [{ path: join(this.dir, name), age: now - statSync(join(this.dir, name)).mtimeMs }];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }

  /**
   * A folder moved aside long ago was left by a submit that stopped half way (killed, or
   * its put-back failed): the draft comes back, rather than lying where nothing reads it.
   */
  private recover(branch: string): void {
    const folder = this.folder(branch);
    const stale = this.asides(branch).filter((a) => a.age >= STALLED_UPLOAD_MS);
    for (const aside of stale) {
      try {
        // (Started again meanwhile, a save say: what's in the aside comes back beside it.)
        if (existsSync(folder)) this.mergeBack(aside.path, folder);
        else renameSync(aside.path, folder);
      } catch {
        // (Another process got there first.)
      }
    }
  }

  /**
   * The draft a save must not overwrite unseen: the branch's, or, while \`pile submit\` has it
   * moved aside to delete it, that one (a save then can't skip the check for want of a folder).
   */
  current(branch: string): Draft {
    const draft = this.get(branch);
    if (draft.rev !== "") return draft;
    // (Only one being removed right now: one left from long ago is recovered by get().)
    const moved = this.asides(branch)
      .filter((a) => a.age < STALLED_UPLOAD_MS)
      .map((a) => this.readAt(a.path))
      .find((d) => d.rev !== "");
    return moved ?? draft;
  }

  /** The draft in `folder` (the branch's, or one moved aside to be deleted). */
  private readAt(folder: string): Draft {
    let saved: { title?: unknown; body?: unknown; updatedAt?: unknown; rev?: unknown; saveIds?: unknown } = {};
    try {
      saved = JSON.parse(readFileSync(join(folder, "draft.json"), "utf8"));
    } catch {
      // No draft yet, or an unreadable one: start over rather than block the branch.
    }
    return {
      title: typeof saved.title === "string" ? saved.title : "",
      body: typeof saved.body === "string" ? saved.body : "",
      assets: this.assetsAt(join(folder, "assets")),
      updatedAt: typeof saved.updatedAt === "string" ? saved.updatedAt : null,
      rev: typeof saved.rev === "string" ? saved.rev : "",
      saveIds: Array.isArray(saved.saveIds) ? saved.saveIds.filter((id): id is string => typeof id === "string") : [],
    };
  }

  /** Whether there is anything to submit: text or files. */
  exists(branch: string): boolean {
    const draft = this.get(branch);
    return !!(draft.title.trim() || draft.body.trim() || draft.assets.length);
  }

  /**
   * Replaces the title and body (written atomically: autosave can be cut off at any time).
   * With `base` (the rev the editor last loaded or saved), a save over a version it hasn't
   * seen, from another tab say, is refused with a 409 rather than overwriting it.
   */
  save(branch: string, change: { title: unknown; body: unknown; base?: unknown; id?: unknown }): Draft {
    if (typeof change.title !== "string" || typeof change.body !== "string") {
      throw new ReviewError(400, "BAD_REQUEST", "A draft needs a title and a body, both text");
    }
    if (change.title.length > 1000 || change.body.length > 1_000_000) throw new ReviewError(413, "DRAFT_TOO_LARGE", "The draft is too long");
    if (change.base !== undefined && typeof change.base !== "string") throw new ReviewError(400, "BAD_REQUEST", "A draft's base is the rev it was loaded at");
    if (change.id !== undefined && (typeof change.id !== "string" || !/^[\w-]{1,64}$/.test(change.id))) throw new ReviewError(400, "BAD_REQUEST", "A save's id is up to 64 letters, digits, - or _");
    const now = this.current(branch);
    // (A draft deleted since, because its PR was opened, takes the save: nothing is overwritten.)
    if (typeof change.base === "string" && change.base !== now.rev && now.rev !== "" && (now.title !== change.title || now.body !== change.body)) {
      throw new ReviewError(409, "DRAFT_CHANGED", "This draft was changed in another tab or window");
    }
    const folder = this.folder(branch);
    this.make(folder);
    const file = join(folder, "draft.json");
    const temp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
    const written = {
      title: change.title,
      body: change.body,
      updatedAt: new Date().toISOString(),
      rev: `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
      saveIds: typeof change.id === "string" ? [...now.saveIds, change.id].slice(-SAVE_IDS) : now.saveIds,
    };
    writeFileSync(temp, `${JSON.stringify({ branch, ...written }, null, 2)}\n`);
    renameSync(temp, file);
    // (What was written, not a read back: \`pile submit\` may have the folder aside that moment.)
    return { ...written, assets: now.assets, updatedAt: written.updatedAt };
  }

  /** Copies an upload into the draft under a safe, unique name. */
  async addAsset(branch: string, fileName: string, req: IncomingMessage): Promise<DraftAsset> {
    const { kind, name } = attachmentName(fileName, req);
    const stored = `${name.stem}-${randomBytes(3).toString("hex")}${name.ext}`;
    const dir = this.assetsDir(branch);
    this.make(dir);
    // (Written under a name that isn't listed until the whole file is in: a submit or another
    // tab never sees half a video.)
    const partial = join(dir, `.${stored}.part`);
    // (There from the start, so a submit sees the upload: the stream opens the file later.)
    writeFileSync(partial, "");
    const size = await streamToFile(req, partial, kind, fileName);
    try {
      renameSync(partial, join(dir, stored));
    } catch {
      // (The folder was moved aside that moment: \`pile submit\` was deleting the draft. The
      // partial went with it: removed there, so it isn't taken for an upload going on.)
      rmSync(partial, { force: true });
      for (const aside of this.asides(branch)) rmSync(join(aside.path, "assets", `.${stored}.part`), { force: true });
      throw new ReviewError(409, "DRAFT_MOVED", `${fileName} didn't go in: the draft was being submitted. Add it again`);
    }
    return { name: stored, kind, size };
  }

  /** Where an asset is, only when `name` is one of this draft's files. */
  assetPath(branch: string, name: string): string {
    const dir = resolve(this.assetsDir(branch));
    const path = resolve(dir, name);
    // (The name check alone rules out separators and dots; this is the second lock.)
    if (!ASSET_NAME.test(name) || !kindOfName(name) || !path.startsWith(dir + sep) || !existsSync(path) || !statSync(path).isFile()) {
      throw new ReviewError(404, "ASSET_NOT_FOUND", "That file isn't in this draft");
    }
    return path;
  }

  removeAsset(branch: string, name: string): void {
    rmSync(this.assetPath(branch, name));
  }

  /** The draft is done with, because its PR exists. */
  remove(branch: string): void {
    rmSync(this.folder(branch), { recursive: true, force: true });
  }

  /**
   * Removes the draft only if it is still the one `seen` (what the PR was made from): text
   * typed, or a file added or removed, while the PR was being made keeps it. Says whether it went.
   */
  removeIfUnchanged(branch: string, seen: Draft, aside_?: () => void): boolean {
    // The review server saves from another process: the folder is moved aside first (one
    // atomic step), so a save from then on starts a new one rather than being deleted with it.
    const folder = this.folder(branch);
    const aside = `${folder}.removing-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(folder, aside);
    } catch {
      return !existsSync(folder);
    }
    try {
      // (A rename keeps the folder's time: stamped now, so it reads as being removed, not as
      // one a killed submit left long ago.)
      this.stamp(aside);
    } catch {
      // (Can't stamp it: put it back and keep the draft rather than risk it.)
      if (!existsSync(folder)) renameSync(aside, folder);
      else this.mergeBack(aside, folder);
      return false;
    }
    aside_?.(); // (tests: a save landing just now)
    // (A file still going up isn't listed yet, but it is being added.)
    if (sameDraft(this.readAt(aside), seen) && !this.uploadingAt(join(aside, "assets"))) {
      // (A save that landed meanwhile started the folder again: what it holds isn't on the PR.)
      if (existsSync(folder)) {
        this.mergeBack(aside, folder);
        return false;
      }
      rmSync(aside, { recursive: true, force: true });
      return true;
    }
    // Changed: put back, unless the folder was started again meanwhile (a save's text is
    // newer and stays; everything else comes back beside it).
    try {
      if (!existsSync(folder)) renameSync(aside, folder);
      else this.mergeBack(aside, folder);
    } catch {
      // (Started again between the check and the rename.)
      this.mergeBack(aside, folder);
    }
    return false;
  }

  /** Sets a folder's time to now (a method of its own, so a test can make it fail). */
  protected stamp(path: string): void {
    const now = new Date();
    utimesSync(path, now, now);
  }

  /** Puts what's in `aside` back beside a folder started again meanwhile: newer files there win. */
  private mergeBack(aside: string, folder: string): void {
    const assets = join(aside, "assets");
    if (existsSync(assets)) {
      mkdirSync(join(folder, "assets"), { recursive: true });
      for (const name of readdirSync(assets)) if (!existsSync(join(folder, "assets", name))) renameSync(join(assets, name), join(folder, "assets", name));
    }
    for (const file of ["draft.json", "submitted.json"]) {
      // (Started again by a file going up, not a save: the text comes back too.)
      if (!existsSync(join(folder, file)) && existsSync(join(aside, file))) renameSync(join(aside, file), join(folder, file));
    }
    rmSync(aside, { recursive: true, force: true });
  }

  /**
   * Whether a file is still going up into the draft: a partial file written to lately. One
   * left by a server that stopped mid-upload goes quiet, and doesn't keep the draft for good.
   */
  uploading(branch: string, now = Date.now()): boolean {
    return this.uploadingAt(this.assetsDir(branch), now);
  }

  private uploadingAt(dir: string, now = Date.now()): boolean {
    try {
      return readdirSync(dir).some((name) => {
        if (!name.startsWith(".") || !name.endsWith(".part")) return false;
        try {
          return now - statSync(join(dir, name)).mtimeMs < STALLED_UPLOAD_MS;
        } catch {
          return false; // done (or gone) since the listing
        }
      });
    } catch {
      return false;
    }
  }

  /** Notes that `pr` was opened from this draft and its files are going up. */
  markSubmitted(branch: string, submitted: Submitted): void {
    const folder = this.folder(branch);
    this.make(folder);
    const file = join(folder, "submitted.json");
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(submitted)}\n`);
    renameSync(temp, file);
  }

  /** The PR has everything it should take from the draft: nothing for a later submit to finish. */
  unmarkSubmitted(branch: string): void {
    rmSync(join(this.folder(branch), "submitted.json"), { force: true });
  }

  /** The PR this draft was opened as, when its files didn't all go up. */
  submitted(branch: string): Submitted | null {
    try {
      const saved = JSON.parse(readFileSync(join(this.folder(branch), "submitted.json"), "utf8")) as { pr?: unknown; body?: unknown; title?: unknown; titleByFlag?: unknown; bodyByFlag?: unknown; uploaded?: unknown; sent?: unknown; sending?: unknown };
      if (typeof saved.pr !== "number" || typeof saved.body !== "string") return null;
      return { pr: saved.pr, body: saved.body, ...(typeof saved.title === "string" ? { title: saved.title } : {}), ...(saved.titleByFlag === true ? { titleByFlag: true } : {}), ...(saved.bodyByFlag === true ? { bodyByFlag: true } : {}), ...(saved.uploaded === true && typeof saved.sent === "string" ? { uploaded: true, sent: saved.sent } : {}), ...(typeof saved.sending === "string" ? { sending: saved.sending } : {}) };
    } catch {
      return null;
    }
  }

  private assetsAt(dir: string): DraftAsset[] {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const kind = kindOfName(name);
      if (!kind || !ASSET_NAME.test(name)) return [];
      try {
        const stat = statSync(join(dir, name));
        return stat.isFile() ? [{ name, kind, size: stat.size }] : [];
      } catch {
        return []; // gone since the listing
      }
    });
  }
}

/** The same text and the same files. */
export function sameDraft(a: Draft, b: Draft): boolean {
  const files = (d: Draft) => d.assets.map((f) => `${f.name}:${f.size}`).join("\n");
  return a.title === b.title && a.body === b.body && files(a) === files(b);
}
