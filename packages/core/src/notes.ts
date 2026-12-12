import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runGitSync } from "./exec.js";
import { LockBusyError, lockFile } from "./file-lock.js";

/** Another pile process kept the notes locked for longer than a change should take. */
export class NotesBusyError extends Error {
  readonly code = "NOTES_BUSY";
  constructor() {
    super("The notes are being changed by another pile process; try again (if none is running, remove .pile/notes.lock)");
  }
}

/**
 * A review note for whoever (or whatever) works on the branch next, usually a coding
 * agent: a comment on a line of the diff, or on the branch as a whole. Notes stay on
 * this machine, in `.pile/notes.json`, with a readable copy in `.pile/notes.md`.
 */
export interface Note {
  id: string;
  branch: string;
  /** The PR the note was written on, if any. */
  pr: number | null;
  /** null for a note on the branch as a whole. */
  path: string | null;
  line: number | null;
  /** RIGHT: the new code; LEFT: the code as it was before the change. */
  side: "LEFT" | "RIGHT" | null;
  /** For a note on the old code of a renamed file: its name before (`path` is the new one). */
  oldPath?: string;
  /** The commit the note was written against. */
  commit: string | null;
  /** The code around the line when the note was written, starting at `codeStart`. */
  code: string[];
  codeStart: number | null;
  body: string;
  createdAt: string;
  done: boolean;
  /** The conversation on the note: the agent's answers and the reviewer's follow-ups. */
  replies?: NoteReply[];
  /** Counts the reviewer's edits and replies: what the agent has to have read. */
  revision?: number;
  /** The `revision` that `pile notes` last showed the agent. */
  seen?: number;
}

export interface NoteReply {
  /** "agent" for replies from `pile notes`, "reviewer" for replies in the review app. */
  author: "agent" | "reviewer";
  body: string;
  createdAt: string;
  /** For an agent's message with `done`: the note's revision then (to tell a repeat of the command). */
  revision?: number;
}

export type NewNote = Omit<Note, "id" | "createdAt" | "done" | "replies" | "revision" | "seen">;

export interface NoteFilter {
  branch?: string;
  /** Only notes that aren't done. */
  open?: boolean;
}

function find(notes: Note[], id: string): Note {
  const note = notes.find((n) => n.id === id);
  if (!note) throw new Error(`No note with id ${id}`);
  return note;
}

export class NotesStore {
  readonly dir: string;
  /**
   * How long a change waits for another process's lock before NotesBusyError. The
   * review server, which can't block its requests, waits briefly and answers busy.
   */
  lockWaitMs = 5_000;
  private readonly file: string;

  constructor(private readonly repoRoot: string) {
    this.dir = join(repoRoot, ".pile");
    this.file = join(this.dir, "notes.json");
  }

  list(filter: NoteFilter = {}): Note[] {
    return this.read().filter((n) => (!filter.branch || n.branch === filter.branch) && (!filter.open || !n.done));
  }

  get(id: string): Note | undefined {
    return this.read().find((n) => n.id === id);
  }

  add(input: NewNote): Note {
    const body = input.body.trim();
    if (!body) throw new Error("A note needs some text");
    return this.mutate((notes) => {
      let id: string;
      do id = randomBytes(3).toString("hex");
      while (notes.some((n) => n.id === id));
      const note: Note = { ...input, body, id, createdAt: new Date().toISOString(), done: false };
      notes.push(note);
      return note;
    });
  }

  /**
   * A new text (the reviewer's edit) asks for more work: it reopens the note and is a
   * change the agent has to read. The same text again changes nothing.
   */
  update(id: string, change: Partial<Pick<Note, "done" | "body">>, options: { byReviewer?: boolean } = {}): Note {
    return this.mutate((notes) => {
      const note = find(notes, id);
      // The reviewer reopening a note asks for more too.
      const edited = change.body !== undefined && change.body !== note.body;
      if (options.byReviewer && change.done === false && note.done && !edited) note.revision = (note.revision ?? 0) + 1;
      if (edited) {
        note.body = change.body!;
        note.done = false;
        note.revision = (note.revision ?? 0) + 1;
      }
      if (change.done !== undefined) note.done = change.done;
      return note;
    });
  }

  /**
   * Records that the agent was shown these notes (`pile notes`), at the revision it was
   * shown: a change made since printing them still counts as unread.
   */
  markSeen(shown: Note[]): void {
    const revisions = new Map(shown.map((n) => [n.id, n.revision ?? 0]));
    const behind = (n: Note) => revisions.has(n.id) && (n.seen ?? 0) < revisions.get(n.id)!;
    if (!this.read().some(behind)) return;
    // (Briefly: being skipped is fine, and `pile notes` shouldn't hang on it.)
    this.mutate((notes) => notes.filter(behind).forEach((n) => (n.seen = revisions.get(n.id)!)), 200);
  }

  /**
   * The agent marks notes done, saying what it did if `message`. Unless the reviewer
   * changed the note (edited it or replied) after the agent was last shown it: then
   * it stays open, since the agent's work answers an older version, and it comes back
   * `changed` for the agent to read (which counts as shown). The message is kept as a
   * reply in both cases.
   */
  resolve(ids: string[], message?: string): Array<{ note: Note; changed: boolean; replied: boolean }> {
    // (An empty message is none.)
    const text = message?.trim();
    // All in one write, every id checked first: an unknown one changes nothing.
    return this.mutate((notes) =>
      // (Each note once: a repeated id would pass the check the second time.)
      [...new Set(ids)].map((id) => find(notes, id)).map((note) => {
        // (Changed, but the reviewer has since closed it: nothing left to refuse.)
        const refused = (note.seen ?? 0) !== (note.revision ?? 0) && !note.done;
        // The message is kept either way, as a reply: what the agent did so far. (Once:
        // running the same command again, with nothing changed since, doesn't repeat it.)
        const last = note.replies?.at(-1);
        const repeat = last?.author === "agent" && last.body === text && last.revision === (note.revision ?? 0);
        const replied = !!text && !repeat;
        if (replied) {
          const reply: NoteReply = { author: "agent", body: text!, createdAt: new Date().toISOString(), revision: note.revision ?? 0 };
          note.replies = [...(note.replies ?? []), reply];
        }
        if (refused) {
          note.seen = note.revision ?? 0;
          return { note, changed: true, replied };
        }
        note.done = true;
        return { note, changed: false, replied };
      }),
    );
  }


  /**
   * Adds a reply. The agent can resolve the note with it (`done`); a reviewer's reply
   * on a finished note reopens it, since it asks for more.
   */
  reply(id: string, author: NoteReply["author"], body: string, options: { done?: boolean } = {}): Note {
    const text = body.trim();
    if (!text) throw new Error("A reply needs some text");
    return this.mutate((notes) => {
      const note = find(notes, id);
      note.replies = [...(note.replies ?? []), { author, body: text, createdAt: new Date().toISOString() }];
      if (options.done !== undefined) note.done = options.done;
      else if (author === "reviewer" && note.done) note.done = false;
      if (author === "reviewer") note.revision = (note.revision ?? 0) + 1;
      return note;
    });
  }

  remove(id: string): void {
    this.mutate((notes) => notes.splice(notes.indexOf(find(notes, id)), 1));
  }

  /** Deletes notes that are done; returns how many. */
  clearDone(filter: Pick<NoteFilter, "branch"> = {}): number {
    return this.mutate((notes) => {
      const before = notes.length;
      const keep = notes.filter((n) => !n.done || (filter.branch && n.branch !== filter.branch));
      notes.splice(0, notes.length, ...keep);
      return before - keep.length;
    });
  }

  /**
   * Reads, changes and writes the notes as one step. The review app and `pile notes`
   * are separate processes writing the same file: without the lock, a change one
   * makes between the other's read and write is lost (an edit undone by the agent's
   * "done", say). Nothing is written when `change` throws.
   */
  private mutate<T>(change: (notes: Note[]) => T, waitMs = this.lockWaitMs): T {
    const release = this.lock(waitMs);
    try {
      const notes = this.readForChange();
      const result = change(notes);
      this.write(notes);
      return result;
    } finally {
      release();
    }
  }

  private lock(waitMs = this.lockWaitMs): () => void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
      ignorePileDir(this.repoRoot);
    }
    try {
      return lockFile(join(this.dir, "notes.lock"), waitMs);
    } catch (error) {
      throw error instanceof LockBusyError ? new NotesBusyError() : error;
    }
  }

  /** The notes, for a change: a file that's there but unreadable isn't taken for none (and overwritten). */
  private readForChange(): Note[] {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let data: { notes?: unknown } | null = null;
    try {
      data = JSON.parse(text);
    } catch {
      // Unreadable: below.
    }
    if (!Array.isArray(data?.notes)) throw new Error(`${this.file} isn't readable; fix or remove it to change notes`);
    return data!.notes as Note[];
  }

  private read(): Note[] {
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data.notes) ? data.notes : [];
    } catch {
      return [];
    }
  }

  private write(notes: Note[]): void {
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ version: 1, notes }, null, 2)}\n`);
    renameSync(temp, this.file);
    writeFileSync(join(this.dir, "notes.md"), formatNotes(notes.filter((n) => !n.done)));
  }
}

/** Keeps `.pile/` out of `git status` through .git/info/exclude, without touching .gitignore. */
export function ignorePileDir(repoRoot: string): void {
  try {
    const gitDir = runGitSync(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoRoot });
    const exclude = join(gitDir, "info", "exclude");
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!current.split("\n").some((l) => l.trim() === "/.pile/")) {
      mkdirSync(join(gitDir, "info"), { recursive: true });
      appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}/.pile/\n`);
    }
  } catch {
    // Not fatal: what's kept there still works, it just shows up as untracked.
  }
}

export function createNotesStore(repoRoot: string): NotesStore {
  return new NotesStore(repoRoot);
}

/**
 * Notes as instructions for a coding agent: what to address, where, with the code the
 * reviewer was looking at, and how to mark each one done.
 */
export function formatNotes(notes: Note[]): string {
  if (notes.length === 0) return "No open review notes.\n";
  const out: string[] = [
    "# Review notes",
    "",
    `${notes.length === 1 ? "A reviewer left a note" : `A reviewer left ${notes.length} notes`} on your changes. Address each one, then resolve it with a short summary of what you did:`,
    "",
    '    pile notes done <id> -m "what you changed"',
    "",
    'If you disagree or need an answer first, reply without resolving: `pile notes reply <id> -m "..."`.',
  ];
  const byBranch = new Map<string, Note[]>();
  for (const note of notes) byBranch.set(note.branch, [...(byBranch.get(note.branch) ?? []), note]);
  for (const [branch, group] of byBranch) {
    if (byBranch.size > 1) out.push("", `## Branch \`${branch}\``);
    for (const note of group) {
      const level = byBranch.size > 1 ? "###" : "##";
      out.push("");
      if (!note.path) {
        out.push(`${level} On the branch as a whole (id \`${note.id}\`)`);
      } else {
        const where =
          note.side === "LEFT" ? `${note.oldPath ? `${note.oldPath} (now ${note.path})` : note.path}, line ${note.line} of the old version` : `${note.path}:${note.line}`;
        out.push(`${level} ${where} (id \`${note.id}\`)`);
        if (note.side === "LEFT") out.push("", "This is about code the change removed or replaced; the reviewer may prefer how it was.");
        if (note.code.length && note.codeStart !== null) {
          const width = String(note.codeStart + note.code.length - 1).length;
          out.push("", "```" + language(note.path));
          note.code.forEach((text, i) => {
            const number = note.codeStart! + i;
            out.push(`${number === note.line ? ">" : " "} ${String(number).padStart(width)} | ${text}`);
          });
          out.push("```");
        }
      }
      out.push("", note.body);
      for (const reply of note.replies ?? []) {
        out.push("", `> **${reply.author === "agent" ? "You (agent)" : "Reviewer"}:** ${reply.body.replace(/\n/g, "\n> ")}`);
      }
    }
  }
  return `${out.join("\n")}\n`;
}

const language = (path: string) => (path.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
