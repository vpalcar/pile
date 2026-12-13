import { describe, expect, it, vi } from "vitest";

// A filesystem without hard links (FAT, some network and container mounts).
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  linkSync: () => {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
  },
}));

const { existsSync, readdirSync } = await import("node:fs");
const { createTestRepo } = await import("./helpers.js");

describe("notes without hard links", () => {
  it("still lock and change, leaving nothing behind", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add({ branch: "feature", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "one" });
    expect(notes.update(note.id, { done: true }).done).toBe(true);
    expect(existsSync(`${notes.dir}/notes.lock`)).toBe(false);
    expect(readdirSync(notes.dir).filter((f) => f.startsWith("notes.lock"))).toEqual([]);
  });
});
