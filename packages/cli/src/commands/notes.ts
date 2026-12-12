import { createPile, formatNotes, NotesBusyError, type Note } from "@pile/core";
import { createResult, exitWithError, formatJson, toCommandError, type OutputOptions } from "../utils/output.js";

export interface NotesCommandOptions {
  /** list (default), done, reply, reopen, rm or clear */
  action?: string;
  ids: string[];
  /** A reply: what was done (with `done`), or an answer or question (with `reply`). */
  message?: string;
  branch?: string;
  all?: boolean;
  options: OutputOptions;
}

/**
 * `pile notes`: the review notes left in `pile review` for the agent working on a
 * branch. Prints them as instructions (or JSON), and marks them done or removes them.
 * Plain text on stdout, so it can be piped straight into an agent:
 *
 *   claude "$(pile notes)"
 */
export async function runNotes({ action = "list", ids, message, branch, all, options }: NotesCommandOptions): Promise<void> {
  try {
    const pile = await createPile();
    const store = pile.notes;
    const current = branch ?? (all ? undefined : await pile.git.getCurrentBranch());
    const print = (data: unknown, text: string) => console.log(options.json ? formatJson(createResult(true, data)) : text);

    switch (action) {
      case "list": {
        const notes = store.list({ branch: current, open: true });
        print({ branch: current ?? null, notes }, formatNotes(notes).trimEnd());
        // What the agent has now read: `done` checks against it. (Not recorded, the
        // listing still stands: `done` then asks to read them again.)
        try {
          store.markSeen(notes);
        } catch {
          // Busy or unwritable.
          process.stderr.write("(Couldn't record these notes as read: `pile notes done` may show changed ones again.)\n");
        }
        return;
      }
      case "done":
      case "reopen": {
        if (ids.length === 0) {
          exitWithError(options, { code: "NEEDS_INPUT", message: `Which note? Pass its id: pile notes ${action} <id>`, hint: "`pile notes` lists them with their ids." }, 2);
        }
        if (action === "done") {
          // (No -m, or -m "": done without a message; -m with only spaces is a mistake.)
          if (message && !message.trim()) exitWithError(options, { code: "EMPTY_REPLY", message: "The message is empty", hint: 'Say what you changed: -m "…", or leave -m out.' }, 2);
          const results = store.resolve(ids, message);
          const done = results.filter((r) => !r.changed).map((r) => r.note);
          const changed = results.filter((r) => r.changed);
          if (changed.length === 0) {
            print({ notes: done }, done.map((n) => `Done: ${describe(n)}`).join("\n"));
            return;
          }
          // The reviewer changed these after the agent last read them: not marked done, and shown now.
          if (!options.json) {
            if (done.length) console.log(done.map((n) => `Done: ${describe(n)}`).join("\n"));
            const one = changed.length === 1;
            const open = changed.every((r) => !r.note.done) ? (one ? ", so it is still open" : ", so they are still open") : "";
            // (Kept now, or by the refusal before this one.)
            const saved = message?.trim() ? ` (your message is kept as a reply${one ? "" : " on each"})` : "";
            console.log(
              formatNotes(changed.map((r) => r.note))
                .replace(
                  /^# Review notes\n\n[^\n]*\n/,
                  one
                    ? `# Changed since you read it\n\nThe reviewer edited or replied to this since \`pile notes\` showed it to you${open}${saved}. Address it as it is now, then resolve it again:\n`
                    : `# Changed since you read them\n\nThe reviewer edited or replied to these since \`pile notes\` showed them to you${open}${saved}. Address them as they are now, then resolve them again:\n`,
                )
                .trimEnd(),
            );
          }
          const notes = changed.map((r) => r.note);
          const failure = {
            code: "NOTE_CHANGED",
            message: `${notes.length === 1 ? `Note ${notes[0].id} was` : `Notes ${notes.map((n) => n.id).join(", ")} were`} changed by the reviewer since you read ${notes.length === 1 ? "it" : "them"}; not marked done`,
            hint: `Read ${options.json ? "the notes in data.changed" : "the change above"}, then run \`pile notes done\` again. (Only what \`pile notes\` shows counts as read, not .pile/notes.md.)`,
          };
          // Not exitWithError: it exits at once, and a pipe could lose the end of the
          // changed notes, which count as read now. The exit code is set; output drains.
          if (options.json) console.log(formatJson({ success: false, error: failure.message, code: failure.code, hint: failure.hint, data: { done, changed: notes } }));
          else process.stderr.write(`✗ ${failure.message}\n  ${failure.hint}\n`);
          process.exitCode = 1;
          return;
        }
        const updated = ids.map((id) => (message ? store.reply(id, "agent", message, { done: false }) : store.update(id, { done: false })));
        print({ notes: updated }, updated.map((n) => `Reopened: ${describe(n)}`).join("\n"));
        return;
      }
      case "reply": {
        if (ids.length !== 1 || !message) {
          exitWithError(options, { code: "NEEDS_INPUT", message: 'Pass one note id and a message: pile notes reply <id> -m "..."' }, 2);
        }
        const note = store.reply(ids[0], "agent", message);
        print({ note }, `Replied: ${describe(note)}`);
        return;
      }
      case "rm": {
        if (ids.length === 0) exitWithError(options, { code: "NEEDS_INPUT", message: "Which note? Pass its id: pile notes rm <id>" }, 2);
        ids.forEach((id) => store.remove(id));
        print({ removed: ids }, `Removed ${ids.length === 1 ? "1 note" : `${ids.length} notes`}.`);
        return;
      }
      case "clear": {
        const count = store.clearDone({ branch: current });
        print({ removed: count }, `Removed ${count === 1 ? "1 finished note" : `${count} finished notes`}.`);
        return;
      }
      default:
        exitWithError(options, { code: "INVALID_ARGUMENT", message: `Unknown action "${action}"`, hint: "Use list, done, reply, reopen, rm or clear." }, 2);
    }
  } catch (error) {
    const failure = toCommandError(error);
    exitWithError(
      options,
      /No note with id/.test(failure.message) ? { ...failure, code: "NOTE_NOT_FOUND" } : error instanceof NotesBusyError ? { ...failure, code: "NOTES_BUSY" } : /needs some text/.test(failure.message) ? { ...failure, code: "EMPTY_REPLY" } : failure,
    );
  }
}

const describe = (note: Note) => `${note.id} ${note.path ? `${note.path}:${note.line}` : note.branch}`;
