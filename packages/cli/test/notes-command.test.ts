import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPile } from "@pile/core";
import { createCliRepo } from "./helpers.js";

describe("pile notes", () => {
  it("prints the current branch's open notes for an agent, and marks them done", async () => {
    const repo = createCliRepo();
    repo.chain(["feature"]);
    const { notes } = await createPile(repo.dir);
    const note = notes.add({ branch: "feature", pr: null, path: "feature.txt", line: 1, side: "RIGHT", commit: null, code: ["feature"], codeStart: 1, body: "Rename this file." });
    notes.add({ branch: "main", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "Not for this branch." });

    const text = repo.pile(["notes"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`## feature.txt:1 (id \`${note.id}\`)`);
    expect(text.stdout).toContain("Rename this file.");
    expect(text.stdout).not.toContain("Not for this branch.");

    const all = repo.pile(["notes", "--all", "--json"]);
    expect(all.json.data.notes).toHaveLength(2);

    expect(repo.pile(["notes", "reply", note.id, "-m", "Rename it to what?"]).stdout).toContain(`Replied: ${note.id}`);
    expect(repo.pile(["notes"]).stdout).toContain("> **You (agent):** Rename it to what?");
    expect(repo.pile(["notes", "done", note.id, "-m", "Renamed to feature-flag.txt."]).stdout).toContain(`Done: ${note.id} feature.txt:1`);
    expect((await createPile(repo.dir)).notes.get(note.id)!.replies!.at(-1)).toMatchObject({ author: "agent", body: "Renamed to feature-flag.txt." });
    expect(repo.pile(["notes"]).stdout).toContain("No open review notes.");
    expect(repo.pile(["notes", "clear", "--json"]).json).toMatchObject({ success: true, data: { removed: 1 } });
  });

  it("asks for an id instead of guessing, and names unknown ones", () => {
    const repo = createCliRepo();
    const missing = repo.pile(["notes", "done", "--json"]);
    expect(missing.code).toBe(2);
    expect(missing.json).toMatchObject({ success: false, code: "NEEDS_INPUT" });
    expect(repo.pile(["notes", "done", "zzzzzz", "--json"]).json).toMatchObject({ success: false, code: "NOTE_NOT_FOUND" });
    expect(repo.pile(["notes", "bogus", "--json"]).json).toMatchObject({ success: false, code: "INVALID_ARGUMENT" });
    expect(repo.pile(["notes", "reply", "abc123", "--json"]).json).toMatchObject({ success: false, code: "NEEDS_INPUT" });
  });
});

describe("a note the reviewer changes while the agent works on it", () => {
  it("isn't marked done on the old version: `done` shows the change and leaves it open", async () => {
    const repo = createCliRepo();
    repo.chain(["feature"]);
    const { notes } = await createPile(repo.dir);
    const note = notes.add({ branch: "feature", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "Handle the empty case." });
    // Never listed, never changed: the agent can resolve it by id.
    const other = notes.add({ branch: "feature", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "Rename it." });
    expect(repo.pile(["notes", "done", other.id]).code).toBe(0);

    expect(repo.pile(["notes"]).stdout).toContain("Handle the empty case.");
    // The reviewer rewords it after the agent read it…
    notes.update(note.id, { body: "Handle the empty and the huge case." });
    // An unknown id among several changes nothing: the changed note isn't counted as read.
    expect(repo.pile(["notes", "done", note.id, "zzzzzz", "--json"]).json).toMatchObject({ code: "NOTE_NOT_FOUND" });
    expect((await createPile(repo.dir)).notes.get(note.id)!.seen ?? 0).toBe(0);
    const refused = repo.pile(["notes", "done", note.id, "-m", "Handled empty."]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("# Changed since you read it");
    expect(refused.stdout).toContain("Handle the empty and the huge case.");
    expect(refused.stderr).toContain("not marked done");
    expect(refused.stdout).toContain("your message is kept as a reply");
    let now = (await createPile(repo.dir)).notes.get(note.id)!;
    expect(now).toMatchObject({ done: false, revision: 1, seen: 1, replies: [{ author: "agent", body: "Handled empty." }] });
    // …and having been shown the change, the agent can resolve it.
    expect(repo.pile(["notes", "done", note.id, "-m", "Handled both."]).code).toBe(0);
    expect((await createPile(repo.dir)).notes.get(note.id)!.done).toBe(true);

    // A reviewer's reply asks for something too.
    notes.reply(note.id, "reviewer", "And the null case?");
    expect(repo.pile(["notes"]).stdout).toContain("And the null case?");
    notes.reply(note.id, "reviewer", "Actually, also undefined.");
    const json = repo.pile(["notes", "done", note.id, "--json"]);
    expect(json.json).toMatchObject({ success: false, code: "NOTE_CHANGED", data: { changed: [{ id: note.id, done: false }] } });
    now = (await createPile(repo.dir)).notes.get(note.id)!;
    expect(now.done).toBe(false);
    expect(repo.pile(["notes", "done", note.id, "-m", "  ", "--json"]).json).toMatchObject({ code: "EMPTY_REPLY" }); // (spaces: a mistake)
    expect(repo.pile(["notes", "done", note.id, "-m", ""]).code).toBe(0); // (an empty message is none)
    expect((await createPile(repo.dir)).notes.get(note.id)!.done).toBe(true);
  });

  it("counts a change made between printing the notes and recording them as read as unread", async () => {
    const repo = createCliRepo();
    const { notes } = await createPile(repo.dir);
    const note = notes.add({ branch: "main", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "v0" });
    notes.update(note.id, { body: "v1" });
    const shown = notes.list({ open: true });
    notes.update(note.id, { body: "v2" });
    notes.markSeen(shown);
    expect(notes.resolve([note.id])[0]).toMatchObject({ changed: true, note: { done: false, body: "v2" } });
    expect(notes.resolve([note.id])[0]).toMatchObject({ changed: false, note: { done: true } });
  });
});

describe("notes written by two processes at once", () => {
  it("loses nothing: the agent's replies and the reviewer's edits all land", async () => {
    const repo = createCliRepo();
    repo.chain(["feature"]);
    const { notes } = await createPile(repo.dir);
    const note = notes.add({ branch: "feature", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "v0" });
    // Separate processes, as `pile notes` and the review app are, each writing in a loop.
    const core = import.meta.resolve("@pile/core");
    const writer = (who: string, count: number) =>
      new Promise<number>((resolve) => {
        const script = `const { createNotesStore } = await import(${JSON.stringify(core)});
          const store = createNotesStore(${JSON.stringify(repo.dir)});
          for (let i = 0; i < ${count}; i++) store.reply(${JSON.stringify(note.id)}, "agent", "${who}-" + i);`;
        spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", (code) => resolve(code ?? 1));
      });
    const writers = Promise.all(["a", "b", "c"].map((who) => writer(who, 40)));
    for (let i = 1; i <= 40; i++) {
      notes.update(note.id, { body: `v${i}` });
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(await writers).toEqual([0, 0, 0]);
    const final = (await createPile(repo.dir)).notes.get(note.id)!;
    expect(final.body).toBe("v40");
    expect(final.replies).toHaveLength(120);
    for (const who of ["a", "b", "c"]) {
      expect(final.replies!.filter((r) => r.body.startsWith(`${who}-`)).map((r) => r.body)).toEqual(Array.from({ length: 40 }, (_, i) => `${who}-${i}`));
    }
  }, 60_000);
});

describe("pile notes while the notes are locked", () => {
  it("still lists them when it can't record them as read", async () => {
    const repo = createCliRepo();
    const { notes } = await createPile(repo.dir);
    const note = notes.add({ branch: "main", pr: null, path: null, line: null, side: null, commit: null, code: [], codeStart: null, body: "Listed" });
    notes.update(note.id, { body: "Listed anyway." }); // (a change for the agent to read)
    // A live process (this one) holds the lock.
    writeFileSync(join(notes.dir, "notes.lock"), `elsewhere ${process.pid} busy`);
    const started = Date.now();
    const listed = repo.pile(["notes", "--json"]);
    expect(Date.now() - started).toBeLessThan(3_000); // (doesn't wait out the lock)
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ success: true, data: { notes: [{ body: "Listed anyway." }] } });
    const done = repo.pile(["notes", "done", notes.list()[0].id, "--json"]);
    expect(done.json).toMatchObject({ success: false, code: "NOTES_BUSY" });
  }, 30_000);
});
