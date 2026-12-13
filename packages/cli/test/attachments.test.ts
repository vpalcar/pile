import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { AttachmentStore, ghAttachProblem, ghWithAttachments, videosAsPlayers } from "../src/review/attachments.js";

const upload = (bytes: number) => Readable.from([Buffer.alloc(bytes)]) as never;

describe("attachments", () => {
  it("keeps images and videos under a unique, markdown-safe name", async () => {
    const store = new AttachmentStore();
    const image = await store.save("Login error (dark).PNG", upload(1000));
    expect(image).toMatchObject({ kind: "image", size: 1000 });
    expect(image.name).toMatch(/^Login-error-dark-[0-9a-f]{6}\.png$/);
    const video = await store.save("demo.mov", upload(10));
    expect(video.kind).toBe("video");
    expect(store.get([image.id, video.id]).map((f) => f.kind)).toEqual(["image", "video"]);
  });

  it("refuses types gh can't attach, files over GitHub's limits, and unknown ids", async () => {
    const store = new AttachmentStore();
    await expect(store.save("notes.pdf", upload(10))).rejects.toMatchObject({ status: 415 });
    await expect(store.save("huge.png", upload(11 * 1024 * 1024))).rejects.toMatchObject({ status: 413 });
    expect(() => store.get(["nope"])).toThrow(/no longer available/);
  });

  it("turns gh's video links into bare URLs (GitHub plays only those), leaving images alone", () => {
    const body = "![shot](https://github.com/user-attachments/assets/a1)\n\n[demo](https://github.com/user-attachments/assets/b2)\n\n[demo](https://example.com)";
    expect(videosAsPlayers(body, ["demo"])).toBe("![shot](https://github.com/user-attachments/assets/a1)\n\nhttps://github.com/user-attachments/assets/b2\n\n[demo](https://example.com)");
  });
});

describe("gh, for uploads", () => {
  /** Runs `fn` with a PATH holding only a fake `gh` (a shell script), or no gh at all. */
  async function withGh<T>(script: string | null, fn: () => Promise<T>): Promise<T> {
    const bin = mkdtempSync(join(tmpdir(), "pile-fake-gh-"));
    if (script !== null) {
      writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, "gh"), 0o755);
    }
    const path = process.env.PATH;
    // (No gh: only the empty folder. CI runners install gh in /usr/bin.)
    process.env.PATH = script === null ? bin : `${bin}:/usr/bin:/bin`;
    try {
      return await fn();
    } finally {
      process.env.PATH = path;
    }
  }
  const run = () => ghWithAttachments({ repo: "o/r", command: ["pr", "edit", "1"], body: "b", files: [] });

  it("says what's wrong when gh is missing, too old, stopped mid-upload, or failing without a word", async () => {
    await expect(withGh(null, run)).rejects.toMatchObject({ code: "GH_MISSING" });
    await expect(withGh(`echo "unknown flag: --attach" >&2; exit 1`, run)).rejects.toMatchObject({ code: "GH_TOO_OLD" });
    await expect(withGh(`kill -9 $$`, run)).rejects.toThrow("GitHub didn't take the attachment: gh was stopped (SIGKILL) before it finished");
    await expect(withGh(`exit 3`, run)).rejects.toThrow("GitHub didn't take the attachment: gh failed (exit code 3)");
    await expect(withGh(`echo "HTTP 422: too big" >&2; exit 1`, run)).rejects.toThrow("GitHub didn't take the attachment: HTTP 422: too big");
  });

  it("checks before a submit whether gh can attach files", async () => {
    expect(await withGh(null, ghAttachProblem)).toMatchObject({ code: "GH_MISSING" });
    expect(await withGh(`echo "Usage: gh pr edit [flags]"`, ghAttachProblem)).toMatchObject({ code: "GH_TOO_OLD" });
    expect(await withGh(`echo "  -a, --attach file   Attach a file"`, ghAttachProblem)).toBeNull();
    // Logged out: the upload would fail after the PR is open.
    expect(await withGh(`if [ "$1" = auth ]; then echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1; fi; echo "  -a, --attach file"`, ghAttachProblem)).toMatchObject({ code: "GH_LOGGED_OUT" });
    // Failing to check (offline, or another account's bad token) isn't "logged out": the upload says what's wrong.
    expect(await withGh(`if [ "$1" = auth ]; then echo "X Failed to log in to github.com: dial tcp: lookup api.github.com: no such host" >&2; exit 1; fi; echo "  -a, --attach file"`, ghAttachProblem)).toBeNull();
    // (gh's invalid-token entry when it can't reach GitHub, which tells you to log in again.)
    expect(await withGh(`if [ "$1" = auth ]; then printf "github.com\\n  X Failed to log in to github.com account me (keyring)\\n  - The token in keyring is invalid.\\n  - To re-authenticate, run: gh auth login -h github.com\\n" >&2; exit 1; fi; echo "  -a, --attach file"`, ghAttachProblem)).toBeNull();
    // A gh that fails to answer isn't called too old: the upload says what's wrong.
    expect(await withGh(`exit 1`, ghAttachProblem)).toBeNull();
  });
});
