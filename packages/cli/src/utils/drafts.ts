import { ignorePileDir } from "@pile/core";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
}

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
    let saved: { title?: unknown; body?: unknown; updatedAt?: unknown } = {};
    try {
      saved = JSON.parse(readFileSync(join(this.folder(branch), "draft.json"), "utf8"));
    } catch {
      // No draft yet, or an unreadable one: start over rather than block the branch.
    }
    return {
      title: typeof saved.title === "string" ? saved.title : "",
      body: typeof saved.body === "string" ? saved.body : "",
      assets: this.assets(branch),
      updatedAt: typeof saved.updatedAt === "string" ? saved.updatedAt : null,
    };
  }

  /** Whether there is anything to submit: text or files. */
  exists(branch: string): boolean {
    const draft = this.get(branch);
    return !!(draft.title.trim() || draft.body.trim() || draft.assets.length);
  }

  /** Replaces the title and body (written atomically: autosave can be cut off at any time). */
  save(branch: string, change: { title: unknown; body: unknown }): Draft {
    if (typeof change.title !== "string" || typeof change.body !== "string") {
      throw new ReviewError(400, "BAD_REQUEST", "A draft needs a title and a body, both text");
    }
    if (change.title.length > 1000 || change.body.length > 1_000_000) throw new ReviewError(413, "DRAFT_TOO_LARGE", "The draft is too long");
    const folder = this.folder(branch);
    this.make(folder);
    const file = join(folder, "draft.json");
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ branch, title: change.title, body: change.body, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    renameSync(temp, file);
    return this.get(branch);
  }

  /** Copies an upload into the draft under a safe, unique name. */
  async addAsset(branch: string, fileName: string, req: IncomingMessage): Promise<DraftAsset> {
    const { kind, name } = attachmentName(fileName, req);
    const stored = `${name.stem}-${randomBytes(3).toString("hex")}${name.ext}`;
    const dir = this.assetsDir(branch);
    this.make(dir);
    const size = await streamToFile(req, join(dir, stored), kind, fileName);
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

  private assets(branch: string): DraftAsset[] {
    let names: string[];
    try {
      names = readdirSync(this.assetsDir(branch)).sort();
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const kind = kindOfName(name);
      if (!kind || !ASSET_NAME.test(name)) return [];
      try {
        const stat = statSync(join(this.assetsDir(branch), name));
        return stat.isFile() ? [{ name, kind, size: stat.size }] : [];
      } catch {
        return []; // gone since the listing
      }
    });
  }
}
