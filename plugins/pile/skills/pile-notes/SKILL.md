---
name: pile-notes
description: Work through review notes left in pile's review app. Use when the user asks you to address, handle or resolve their review notes or pile notes, when a prompt starts with notes from `pile notes`, or when a repository has open notes in .pile/notes.md.
allowed-tools: Bash(pile notes *), Bash(pile notes)
---

# Review notes from pile

The user reviews your work in `pile review` and leaves notes for you on lines of the diff or on the branch as a whole. Notes stay on their machine; they are instructions for you, not GitHub comments.

## Read the notes

```bash
pile notes            # open notes on the current branch, with the code around each line
pile notes --json     # the same as structured data
pile notes --all      # notes on every branch
```

If the prompt already starts with the output of `pile notes`, you have them. Each note has an id (like `a7a3d6`), a location (`src/search/api.ts:16`), the code the reviewer was looking at with the line marked `>`, and the comment. A note on the old side of the diff usually means the previous version was better.

Only what `pile notes` or `pile notes --json` shows counts as read. Don't rely on `.pile/notes.md` alone.

## Answer each note

Work through the notes one at a time. For each one, either:

- **Resolve it** once you've made the change, with a short summary of what changed:

  ```bash
  pile notes done a7a3d6 -m "Reject negative and non-numeric cursors with a 400."
  ```

- **Reply without resolving** when you disagree, need a decision, or the note is a question:

  ```bash
  pile notes reply a7a3d6 -m "Should an out-of-range cursor return an empty page or a 400?"
  ```

Keep messages to one or two plain sentences that say what changed or what you need. The reviewer sees them live under the note in the review app.

## When `done` refuses

If the reviewer edited, replied to or reopened a note after you last ran `pile notes`, `pile notes done` doesn't close it. It prints the note as it is now and exits with the code `NOTE_CHANGED`; your message is kept as a reply. Read the change, act on it, then run `done` again.

`NOTES_BUSY` means the review app is writing the notes file; wait a moment and retry.

## Rules

- Don't resolve a note you haven't acted on. Reply instead.
- Don't delete notes (`pile notes rm`, `pile notes clear`) unless the user asks.
- Make the code change before `done`, and commit it as the user prefers (for a pile stack, often `pile modify` on the branch the note is on).
