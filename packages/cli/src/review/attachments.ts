import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, createWriteStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { ReviewError } from "./errors.js";

/**
 * Images and videos for PR descriptions and comments. GitHub has no API for its
 * attachments, but the GitHub CLI (2.99+) uploads them with `--attach` and rewrites
 * `![alt](./file.png)` references in the body to the uploaded asset. So files wait
 * here until the body is saved, and then `gh` does the upload.
 */

export type AttachmentKind = "image" | "video";

/** What `gh --attach` takes, and GitHub's limits for each (videos: 10 MB on free plans). */
const TYPES: Record<string, AttachmentKind> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".webp": "image",
  ".svg": "image",
  ".mp4": "video",
  ".mov": "video",
  ".webm": "video",
};
const MAX_BYTES: Record<AttachmentKind, number> = { image: 10 * 1024 * 1024, video: 100 * 1024 * 1024 };

export interface Attachment {
  id: string;
  /** The file name the body refers to, as `./name`; unique within this session. */
  name: string;
  kind: AttachmentKind;
  size: number;
}

/** The kind for a file name, or a 415 (the upload `req`, if any, is drained so the reply gets through). */
export function attachmentName(fileName: string, req?: IncomingMessage): { kind: AttachmentKind; name: { stem: string; ext: string } } {
  const ext = extname(fileName).toLowerCase();
  const kind = TYPES[ext];
  if (!kind) {
    req?.resume();
    throw new ReviewError(415, "UNSUPPORTED_ATTACHMENT", `${fileName} can't be attached: use PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM`);
  }
  // (Only the file's own name, whatever path it came with; never starting with a dot or dash.)
  const own = fileName.split(/[\\/]/).pop()!;
  const stem = own.slice(0, own.length - ext.length).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 60) || kind;
  return { kind, name: { stem, ext } };
}

/** The kind of a stored file name (by extension), or null when it isn't one we attach. */
export function kindOfName(name: string): AttachmentKind | null {
  return TYPES[extname(name).toLowerCase()] ?? null;
}

/** Writes an upload to `path`, stopping at GitHub's size limit for its kind. Whatever stops it, no partial file stays. */
export function streamToFile(req: IncomingMessage, path: string, kind: AttachmentKind, fileName: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const out = createWriteStream(path);
    let bytes = 0;
    let failed = false;
    // (The file is removed once the stream has closed: it may not even have opened yet.)
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      req.resume();
      out.once("close", () => {
        rmSync(path, { force: true });
        reject(error);
      });
      out.destroy();
    };
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES[kind]) fail(new ReviewError(413, "ATTACHMENT_TOO_LARGE", `${fileName} is too large: images can be up to 10 MB, videos up to 100 MB (10 MB on free plans)`));
    });
    req.pipe(out);
    out.on("finish", () => resolve(bytes));
    out.on("error", fail);
    req.on("error", fail);
    // A connection cut mid-upload ends the request without "end" and without an error.
    req.on("aborted", () => fail(new ReviewError(400, "UPLOAD_CUT_OFF", `${fileName} didn't arrive in full`)));
    req.on("close", () => {
      if (req.complete === false) fail(new ReviewError(400, "UPLOAD_CUT_OFF", `${fileName} didn't arrive in full`));
    });
  });
}

export class AttachmentStore {
  private readonly dir = mkdtempSync(join(tmpdir(), "pile-attachments-"));
  private readonly files = new Map<string, Attachment & { path: string }>();

  constructor() {
    process.once("exit", () => rmSync(this.dir, { recursive: true, force: true }));
  }

  /** Streams an upload to disk, refusing types `gh` can't attach and files over GitHub's limits. */
  async save(fileName: string, req: IncomingMessage): Promise<Attachment> {
    const { kind, name } = attachmentName(fileName, req);
    const id = randomBytes(8).toString("hex");
    const stored = `${name.stem}-${id.slice(0, 6)}${name.ext}`;
    const path = join(this.dir, stored);
    const size = await streamToFile(req, path, kind, fileName);
    const attachment = { id, name: stored, kind, size };
    this.files.set(id, { ...attachment, path });
    return attachment;
  }

  /** The files for these ids; unknown ids (from another session) are an error. */
  get(ids: string[]): Array<{ name: string; path: string; kind: AttachmentKind }> {
    return ids.map((id) => {
      const file = this.files.get(id);
      if (!file) throw new ReviewError(400, "ATTACHMENT_GONE", "An attachment is no longer available; add it again");
      return { name: file.name, path: file.path, kind: file.kind };
    });
  }
}

/**
 * Runs `gh <command> --body-file … --attach …`: the body and its files sit side by
 * side in a scratch folder, so `./name` references resolve and are rewritten by `gh`.
 */
export async function ghWithAttachments(options: { repo: string; command: string[]; body: string; files: Array<{ name: string; path: string }> }): Promise<string> {
  const work = mkdtempSync(join(tmpdir(), "pile-gh-"));
  try {
    writeFileSync(join(work, "body.md"), options.body);
    for (const file of options.files) copyFileSync(file.path, join(work, file.name));
    const args = [...options.command, "--repo", options.repo, "--body-file", "body.md", ...options.files.flatMap((f) => ["--attach", `./${f.name}`])];
    return await new Promise<string>((resolve, reject) => {
      execFile("gh", args, { cwd: work, timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim());
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reject(new ReviewError(501, "GH_MISSING", "Uploading images and videos needs the GitHub CLI", "Install gh 2.99 or later (https://cli.github.com) and run `gh auth login`."));
        }
        if (/unknown flag: --attach/.test(stderr)) {
          return reject(new ReviewError(501, "GH_TOO_OLD", "Uploading images and videos needs gh 2.99 or later", "Update the GitHub CLI (for example `brew upgrade gh`)."));
        }
        // (gh stopped by a signal, or failing without a word, says nothing on stderr.)
        const quiet = error.signal ? `gh was stopped (${error.signal}) before it finished` : `gh failed (exit code ${String(error.code)})`;
        const said = stderr.trim().split("\n").filter(Boolean).at(-1) ?? quiet;
        reject(new ReviewError(502, "GH_FAILED", `GitHub didn't take the attachment: ${said}`));
      });
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Why `gh` can't upload attachments here (not installed, or older than --attach), or null
 * when it can: asked before a PR is opened from a draft with files, so a missing gh stops
 * the submit with the draft whole instead of opening a PR without its files.
 */
export function ghAttachProblem(): Promise<ReviewError | null> {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "edit", "--help"], { timeout: 30_000 }, (error, stdout) => {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return resolve(new ReviewError(501, "GH_MISSING", "Uploading images and videos needs the GitHub CLI", "Install gh 2.99 or later (https://cli.github.com) and run `gh auth login`."));
      }
      // (gh there but failing to answer, a timeout say: the upload itself will say what's wrong.)
      if (error) return resolve(null);
      if (!/--attach\b/.test(stdout)) {
        return resolve(new ReviewError(501, "GH_TOO_OLD", "Uploading images and videos needs gh 2.99 or later", "Update the GitHub CLI (for example `brew upgrade gh`)."));
      }
      // (Installed and new enough, but it must be logged in to upload.)
      // Only a plain "not logged in" counts: gh also fails this when it can't reach GitHub to
      // check the token (offline), or when another, inactive account's token is bad.
      execFile("gh", ["auth", "status", "--hostname", "github.com", "--active"], { timeout: 30_000 }, (authError, out, err) => {
        const said = `${out}\n${err}`;
        // ("Failed to log in" / "token … is invalid": gh couldn't check, or an old token; not a plain logged-out.)
        if (authError && /not logged in|no accounts/i.test(said) && !/failed to log in|invalid|timeout|could not|network|dial tcp|unreachable/i.test(said)) {
          return resolve(new ReviewError(501, "GH_LOGGED_OUT", "Uploading images and videos needs the GitHub CLI logged in", "Run `gh auth login`."));
        }
        resolve(null);
      });
    });
  });
}

/**
 * GitHub plays a video only from a bare asset URL on its own line, but gh rewrites a
 * `![label](./clip.mp4)` reference to a link (`[label](url)`). Turns those links (not
 * images, which keep their `!`) back into bare URLs.
 */
export function videosAsPlayers(body: string, labels: string[]): string {
  let out = body;
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<!!)\\[${escaped}\\]\\((https://github\\.com/user-attachments/assets/[^)\\s]+)\\)`, "g"), "$1");
  }
  return out;
}

