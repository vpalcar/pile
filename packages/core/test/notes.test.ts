import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatNotes, NotesBusyError, type NewNote } from "../src/notes.js";
import { createTestRepo } from "./helpers.js";

const line = (extra: Partial<NewNote> = {}): NewNote => ({
  branch: "feature",
  pr: null,
  path: "src/api.ts",
  line: 12,
  side: "RIGHT",
  commit: "abc123",
  code: ["  const a = 1;", "  const b = 2;", "  return a + b;"],
  codeStart: 11,
  body: "Name these after what they mean.",
  ...extra,
});

describe("notes", () => {
  it("adds, filters, completes and clears notes", async () => {
    const repo = createTestRepo();
    const { notes } = await repo.pile();
    const first = notes.add(line());
    notes.add(line({ branch: "other", body: "Elsewhere" }));
    const general = notes.add(line({ path: null, line: null, side: null, code: [], codeStart: null, body: "Add a test for the empty case." }));

    expect(first.id).toMatch(/^[0-9a-f]{6}$/);
    expect(notes.list({ branch: "feature" }).map((n) => n.body)).toEqual(["Name these after what they mean.", "Add a test for the empty case."]);

    notes.update(first.id, { done: true });
    expect(notes.list({ branch: "feature", open: true }).map((n) => n.id)).toEqual([general.id]);
    expect(notes.clearDone({ branch: "feature" })).toBe(1);
    expect(notes.list().length).toBe(2);

    notes.remove(general.id);
    expect(notes.list().map((n) => n.branch)).toEqual(["other"]);
    expect(() => notes.update("nope00", { done: true })).toThrow(/No note/);
    expect(() => notes.add(line({ body: "   " }))).toThrow(/text/);
  });

  it("keeps .pile out of git status and writes a readable copy", async () => {
    const repo = createTestRepo();
    const { notes } = await repo.pile();
    notes.add(line());
    expect(repo.git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo.dir, ".git", "info", "exclude"), "utf8")).toContain("/.pile/");
    expect(existsSync(join(repo.dir, ".pile", "notes.md"))).toBe(true);
    // Only added once.
    notes.add(line());
    expect(readFileSync(join(repo.dir, ".git", "info", "exclude"), "utf8").match(/\/\.pile\//g)?.length).toBe(1);
  });
});

describe("replies", () => {
  it("the agent resolves with a reply; a reviewer's reply reopens", async () => {
    const repo = createTestRepo();
    const { notes } = await repo.pile();
    const note = notes.add(line());
    expect(notes.reply(note.id, "agent", "Renamed to subtotal and tax.", { done: true })).toMatchObject({ done: true, replies: [{ author: "agent", body: "Renamed to subtotal and tax." }] });
    const reopened = notes.reply(note.id, "reviewer", "Tax should be taxRate.");
    expect(reopened.done).toBe(false);
    expect(reopened.replies!.map((r) => r.author)).toEqual(["agent", "reviewer"]);
    expect(notes.reply(note.id, "agent", "Is it a rate or an amount?").done).toBe(false);
    expect(() => notes.reply(note.id, "agent", " ")).toThrow(/text/);
  });

  it("shows the conversation to the agent", () => {
    const text = formatNotes([{ ...line(), id: "a1b2c3", createdAt: "", done: false, replies: [{ author: "agent", body: "Done.", createdAt: "" }, { author: "reviewer", body: "Not quite.", createdAt: "" }] }]);
    expect(text).toContain("> **You (agent):** Done.");
    expect(text).toContain("> **Reviewer:** Not quite.");
  });
});

describe("formatNotes", () => {
  const note = (extra: Partial<NewNote> = {}) => ({ ...line(extra), id: "a1b2c3", createdAt: "", done: false });

  it("shows where, the code with the line marked, the comment, and how to finish", () => {
    const text = formatNotes([note()]);
    expect(text).toContain("## src/api.ts:12 (id `a1b2c3`)");
    expect(text).toContain("```ts\n  11 |   const a = 1;\n> 12 |   const b = 2;\n  13 |   return a + b;\n```");
    expect(text).toContain("Name these after what they mean.");
    expect(text).toContain('pile notes done <id> -m "what you changed"');
    expect(text).toContain("pile notes reply <id>");
  });

  it("says when a note is about the old code", () => {
    expect(formatNotes([note({ side: "LEFT" })])).toContain("line 12 of the old version");
  });

  it("groups by branch when there are several", () => {
    const text = formatNotes([note(), note({ branch: "other" })]);
    expect(text).toContain("## Branch `feature`");
    expect(text).toContain("### src/api.ts:12");
  });

  it("says so when there's nothing to do", () => {
    expect(formatNotes([])).toBe("No open review notes.\n");
  });
});

describe("editing and the lock", () => {
  const general = (body: string): NewNote => line({ path: null, line: null, side: null, code: [], codeStart: null, body });
  type Internals = { lock(): () => void };
  /** Where this process runs, as a lock names it (host, and pid namespace on Linux). */
  const place = (notes: object) => {
    const release = (notes as Internals).lock();
    const token = readFileSync(join((notes as { dir: string }).dir, "notes.lock"), "utf8");
    release();
    return token.split(" ")[0];
  };

  it("an edit to new text reopens the note and counts as a change; the same text again changes nothing", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("Cover the empty case."));
    notes.update(note.id, { done: true });
    expect(notes.update(note.id, { body: "Cover the empty case." })).toMatchObject({ done: true });
    expect(notes.get(note.id)!.revision ?? 0).toBe(0);
    expect(notes.update(note.id, { body: "Cover the huge case too." })).toMatchObject({ done: false, revision: 1 });
  });

  it("takes over a lock whose owner died, or that is far too old, and leaves no lock behind", async () => {
    const { notes } = await createTestRepo().pile();
    const first = notes.add(general("one"));
    const lock = join(notes.dir, "notes.lock");
    const here = place(notes);
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
    writeFileSync(lock, `${here} ${dead} deadbeef`);
    const started = Date.now();
    notes.update(first.id, { done: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(existsSync(lock)).toBe(false);
    // Alive, elsewhere, or half written, but written a minute ago (by the disk's clock);
    // and a clearer that died, likewise.
    const old = (Date.now() - 60_000) / 1000;
    for (const held of [`${here} ${process.pid} stuck`, "elsewhere 1 stuck", ""]) {
      writeFileSync(lock, held);
      utimesSync(lock, old, old);
      writeFileSync(`${lock}.clear`, "elsewhere 2 gone");
      utimesSync(`${lock}.clear`, old, old);
      notes.update(first.id, { done: false });
      expect(existsSync(lock) || existsSync(`${lock}.clear`)).toBe(false);
    }
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(notes.dir).filter((f) => f.startsWith("notes.lock"))).toEqual([]);
  });

  it("waits for a lock a live owner holds, then says the notes are busy and leaves that lock alone", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("one"));
    const lock = join(notes.dir, "notes.lock");
    // Live here; on another host (a container), whose pids can't be checked; or half written.
    const here = place(notes);
    // (A process elsewhere with a pid that is dead here, as in another pid namespace.)
    const deadHere = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
    notes.lockWaitMs = 1_000;
    // (A machine named as this one is now, but not this boot of it: a hostname isn't the machine.)
    for (const held of [`${here} ${process.pid} someone-else`, `${here}/pid:[1] ${deadHere} x`, `${hostname()} ${deadHere} x`, "elsewhere 999999 x", "", `${here} `]) {
      writeFileSync(lock, held);
      expect(() => notes.update(note.id, { done: true })).toThrow(NotesBusyError);
      expect(readFileSync(lock, "utf8")).toBe(held);
    }
    expect(notes.get(note.id)!.done).toBe(false);
  }, 30_000);

  it("removes only its own lock: one another process took over is left in place", async () => {
    const { notes } = await createTestRepo().pile();
    notes.add(general("one"));
    const lock = join(notes.dir, "notes.lock");
    const release = (notes as unknown as { lock(): () => void }).lock();
    writeFileSync(lock, `elsewhere 1 the-new-owner`);
    release();
    expect(readFileSync(lock, "utf8")).toBe(`elsewhere 1 the-new-owner`);
  });

  it("keeps a refused done's message once, however often the agent runs it", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("one"));
    notes.update(note.id, { body: "two" });
    expect(notes.resolve([note.id], "Did it.")[0]).toMatchObject({ changed: true });
    expect(notes.resolve([note.id], "Did it.")[0]).toMatchObject({ changed: false, note: { done: true } });
    expect(notes.get(note.id)!.replies!.map((r) => r.body)).toEqual(["Did it."]);
  });

  it("refuses a changed note even when its id is given twice; one the reviewer closed is just done", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("one"));
    notes.update(note.id, { body: "two" });
    expect(notes.resolve([note.id, note.id])).toMatchObject([{ changed: true, note: { done: false } }]);
    notes.update(note.id, { body: "three" });
    notes.update(note.id, { done: true }); // the reviewer closes it themselves
    expect(notes.resolve([note.id])).toMatchObject([{ changed: false, note: { done: true } }]);
  });

  it("running a partly refused done again adds its message to no note twice", async () => {
    const { notes } = await createTestRepo().pile();
    const a = notes.add(general("a"));
    const b = notes.add(general("b"));
    notes.update(b.id, { body: "b, changed" });
    expect(notes.resolve([a.id, b.id], "Fixed.").map((r) => r.changed)).toEqual([false, true]);
    notes.resolve([a.id, b.id], "Fixed.");
    expect([a, b].map((n) => notes.get(n.id)!.replies!.length)).toEqual([1, 1]);
    expect(notes.get(b.id)!.done).toBe(true);
  });

  it("keeps the same message again for a new round of work", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("one"));
    notes.resolve([note.id], "Fixed.");
    notes.update(note.id, { body: "Also null." }); // reopens, a change
    notes.markSeen(notes.list());
    expect(notes.resolve([note.id], "Fixed.")).toMatchObject([{ changed: false, replied: true }]);
    expect(notes.get(note.id)!.replies!.map((r) => r.body)).toEqual(["Fixed.", "Fixed."]);
  });

  it("counts the reviewer reopening a note as a change, not the agent doing so", async () => {
    const { notes } = await createTestRepo().pile();
    const note = notes.add(general("one"));
    notes.update(note.id, { done: true });
    expect(notes.update(note.id, { done: false }).revision ?? 0).toBe(0);
    notes.update(note.id, { done: true });
    expect(notes.update(note.id, { done: false }, { byReviewer: true }).revision).toBe(1);
    notes.update(note.id, { done: true });
    // (Also when the same text comes with it.)
    expect(notes.update(note.id, { body: "one", done: false }, { byReviewer: true }).revision).toBe(2);
  });

  it("won't overwrite a notes file it can't read", async () => {
    const { notes } = await createTestRepo().pile();
    notes.add(general("one"));
    const file = join(notes.dir, "notes.json");
    writeFileSync(file, "{ not json");
    expect(() => notes.add(general("two"))).toThrow(/isn't readable/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});
