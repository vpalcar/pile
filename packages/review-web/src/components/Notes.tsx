import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot, Check, Copy, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { AgentNote, Detail } from "../api";
import { api } from "../lib/client";
import { keys, queryClient } from "../lib/queries";
import { copy, plural, timeAgo } from "../lib/util";
import { Composer } from "./Composer";
import { fileAnchor } from "./FileDiff";
import { Button, cx, Pill, useToast } from "./ui";

/** Where a comment goes: the GitHub review, or a note for the agent (.pile/notes.json). */
export type CommentTarget = "github" | "agent";

interface NotesApi {
  notes: AgentNote[];
  /** Comments can go to GitHub here (a PR you can comment on). */
  github: boolean;
  target: CommentTarget;
  setTarget: (target: CommentTarget) => void;
  /** The command that hands the notes to an agent. */
  command: string;
  add: (note: { path?: string; line?: number; side?: "LEFT" | "RIGHT"; body: string }) => Promise<void>;
  reply: (id: string, body: string) => Promise<void>;
  edit: (id: string, body: string) => Promise<void>;
  setDone: (id: string, done: boolean) => void;
  remove: (id: string) => void;
}

const NotesContext = createContext<NotesApi | null>(null);
export const useNotes = () => useContext(NotesContext);

/**
 * Notes for the agent on this PR or branch. On your own PRs and local branches new
 * comments default to notes; on someone else's PR, to your GitHub review.
 */
export function NotesProvider({ detail, currentBranch, children }: { detail: Detail; currentBranch: string | null; children: ReactNode }) {
  const toast = useToast();
  const key = keys.notes(detail.branch);
  // The agent answers through `pile notes`, outside the app: poll so replies show up live.
  // (Not while a change is on its way: a poll sent then could read the file before the
  // change is written and show the note as it was until the next one.)
  const writeKey = ["notes-write", detail.branch];
  const { data: notes = [] } = useQuery({
    queryKey: key,
    queryFn: () => api.notes(detail.branch),
    staleTime: 2_000,
    refetchInterval: () => (queryClient.isMutating({ mutationKey: writeKey }) ? false : 4_000),
  });
  const seen = useRef<Map<string, number> | null>(null);
  useEffect(() => {
    const replies = new Map(notes.map((n) => [n.id, n.replies?.filter((r) => r.author === "agent").length ?? 0]));
    if (seen.current) {
      const answered = notes.filter((n) => (replies.get(n.id) ?? 0) > (seen.current!.get(n.id) ?? 0));
      if (answered.length) {
        const resolved = answered.filter((n) => n.done).length;
        toast(
          <>
            <Bot size={14} className="text-merged" />
            {resolved === answered.length ? `Your agent resolved ${plural(resolved, "note")}` : `Your agent replied to ${plural(answered.length, "note")}`}
          </>,
          { key: "agent" },
        );
      }
    }
    seen.current = replies;
  }, [notes, toast]);
  const github = detail.number !== null && detail.can.comment;
  const [target, setTarget] = useState<CommentTarget>(github && detail.can.review ? "github" : "agent");
  const fail = (error: Error) => toast(<span className="text-bad">{error.message}</span>, { key: "note" });
  // Every change to the notes: a poll already on its way may have read the file before
  // the change was written, so it's cancelled first (and the list read again after),
  // or it lands later and puts the old text back. The server's answer is shown as soon
  // as it comes. `optimistic` shows the change before that.
  const useWrite = <V,>(write: (v: V) => Promise<AgentNote | null>, optimistic?: (all: AgentNote[], v: V) => AgentNote[], adds = false) =>
    useMutation({
      mutationKey: writeKey,
      mutationFn: write,
      onMutate: async (v: V) => {
        await queryClient.cancelQueries({ queryKey: key });
        if (optimistic) queryClient.setQueryData<AgentNote[]>(key, (all = []) => optimistic(all, v));
      },
      // (Only a new note is added: one deleted meanwhile stays deleted.)
      onSuccess: (note: AgentNote | null) => {
        if (note)
          queryClient.setQueryData<AgentNote[]>(key, (all = []) =>
            all.some((n) => n.id === note.id) ? all.map((n) => (n.id === note.id ? note : n)) : adds ? [...all, note] : all,
          );
      },
      onError: fail,
      // (Not awaited: the composer is done once the server has answered.)
      // (Only after the last of several changes on their way: an earlier one's read
      // could reach the server before a later one is written.)
      onSettled: () => {
        if (queryClient.isMutating({ mutationKey: writeKey }) <= 1) void queryClient.invalidateQueries({ queryKey: key });
      },
    });

  const add = useWrite((note: Parameters<NotesApi["add"]>[0]) => api.addNote({ ref: detail.ref, ...note }), undefined, true);
  const update = useWrite(
    ({ id, done }: { id: string; done: boolean }) => api.updateNote(id, { done }),
    (all, { id, done }) => all.map((n) => (n.id === id ? { ...n, done } : n)),
  );
  const edit = useWrite(({ id, body }: { id: string; body: string }) => api.updateNote(id, { body }));
  const reply = useWrite(({ id, body }: { id: string; body: string }) => api.replyToNote(id, body));
  const remove = useWrite(
    (id: string) => api.removeNote(id).then(() => null),
    (all, id) => all.filter((n) => n.id !== id),
  );

  const value = useMemo<NotesApi>(
    () => ({
      notes,
      github,
      target: github ? target : "agent",
      setTarget,
      command: currentBranch === detail.branch ? "pile notes" : `pile notes --branch ${detail.branch}`,
      // (These throw on failure, after the toast: the composer keeps the text.)
      add: (note) =>
        add.mutateAsync(note).then(() =>
          toast(
            <>
              <Bot size={14} className="text-merged" /> Note saved for your agent
            </>,
            { key: "note" },
          ),
        ),
      reply: (id, body) => reply.mutateAsync({ id, body }).then(() => {}),
      edit: (id, body) => edit.mutateAsync({ id, body }).then(() => {}),
      setDone: (id, done) => update.mutate({ id, done }),
      remove: (id) => remove.mutate(id),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [notes, github, target, currentBranch, detail.branch],
  );
  return <NotesContext.Provider value={value}>{children}</NotesContext.Provider>;
}

/** Review comment or note for the agent, in a composer's footer. */
export function TargetSwitch() {
  const notes = useNotes();
  if (!notes?.github) return <span className="inline-flex items-center gap-1.5 text-merged"><Bot size={13} /> Note for your agent</span>;
  return (
    <span className="inline-flex rounded-md border border-line bg-bg p-0.5" role="radiogroup" aria-label="Comment goes to">
      {(
        [
          ["github", "Review comment"],
          ["agent", "Note for agent"],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={notes.target === value}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => notes.setTarget(value)}
          className={cx(
            "inline-flex h-6 items-center gap-1 rounded px-2 text-[11.5px]",
            notes.target === value ? (value === "agent" ? "bg-merged-soft text-merged" : "bg-panel-3 text-fg") : "text-fg-3 hover:text-fg-2",
          )}
        >
          {value === "agent" && <Bot size={12} />}
          {label}
        </button>
      ))}
    </span>
  );
}

/** One note, inline in the diff or in the notes section. */
export function NoteCard({ note, location }: { note: AgentNote; location?: ReactNode }) {
  const notes = useNotes()!;
  const [editing, setEditing] = useState(false);
  return (
    <div className={cx("border-b border-line bg-merged-soft/40 px-3.5 py-3 last:border-b-0", note.done && "opacity-60")} data-note={note.id}>
      <div className="mb-1.5 flex h-6 items-center gap-2 leading-none text-fg-3">
        <Bot size={14} className="shrink-0 text-merged" />
        <b className="shrink-0 whitespace-nowrap font-medium text-fg">Note for agent</b>
        {location}
        <span className="shrink-0 whitespace-nowrap">{timeAgo(note.createdAt)}</span>
        {note.done && <Pill tone="green">Done</Pill>}
        <span className="flex-1" />
        <Button variant="ghost" size="sm" className="shrink-0" onClick={() => notes.setDone(note.id, !note.done)} aria-label={note.done ? "Reopen note" : "Mark note done"}>
          {note.done ? <RotateCcw size={12} /> : <Check size={12} />}
          {note.done ? "Reopen" : "Done"}
        </Button>
        <Button variant="ghost" size="sm" icon className="shrink-0" onClick={() => setEditing(true)} aria-label="Edit note" data-tip="Edit">
          <Pencil size={12} />
        </Button>
        <Button variant="ghost" size="sm" icon className="shrink-0" onClick={() => notes.remove(note.id)} aria-label="Delete note" data-tip="Delete">
          <Trash2 size={12} />
        </Button>
      </div>
      {editing ? (
        <Composer
          autoFocus
          inset
          initialText={note.body}
          placeholder="Note for your agent"
          submitLabel="Save"
          onCancel={() => setEditing(false)}
          onSubmit={async (body) => {
            await notes.edit(note.id, body);
            setEditing(false);
          }}
        />
      ) : (
        <div className={cx("whitespace-pre-wrap", note.done && !note.replies?.length && "line-through decoration-fg-4")}>{note.body}</div>
      )}
      <NoteThread note={note} />
    </div>
  );
}

/** The agent's answers and your follow-ups under a note, and a box to reply. */
function NoteThread({ note }: { note: AgentNote }) {
  const notes = useNotes()!;
  const [replying, setReplying] = useState(false);
  return (
    <div className="mt-2">
      {note.replies?.map((r, i) => (
        <div key={i} className="mt-2 flex gap-2 border-l-2 border-line-2 pl-3" data-reply={r.author}>
          <div className="min-w-0 flex-1">
            <div className="mb-0.5 flex items-center gap-1.5 text-xs text-fg-3">
              {r.author === "agent" ? <Bot size={12} className="text-merged" /> : null}
              <b className="font-medium text-fg-2">{r.author === "agent" ? "Agent" : "You"}</b>
              {timeAgo(r.createdAt)}
            </div>
            <div className="whitespace-pre-wrap text-fg">{r.body}</div>
          </div>
        </div>
      ))}
      {replying ? (
        <div className="mt-2">
          <Composer
            autoFocus
            inset
            placeholder={note.done ? "Not quite? Reply to reopen it" : "Reply to your agent"}
            submitLabel="Reply"
            onCancel={() => setReplying(false)}
            onSubmit={async (body) => {
              await notes.reply(note.id, body);
              setReplying(false);
            }}
          />
        </div>
      ) : (
        <Button variant="ghost" size="sm" className="-ml-2 mt-1 text-fg-3" onClick={() => setReplying(true)}>
          Reply…
        </Button>
      )}
    </div>
  );
}

/**
 * Notes about the PR or branch as a whole, first thing on the page: a collapsed
 * composer, and a count of the line notes that sit in the diff.
 */
export function PrNotes({ local }: { local: boolean }) {
  const notes = useNotes();
  const [adding, setAdding] = useState(false);
  const toast = useToast();
  if (!notes) return null;
  const general = notes.notes.filter((n) => !n.path);
  const lines = notes.notes.length - general.length;
  return (
    <section className="mt-6" data-pr-notes>
      <div className="overflow-hidden rounded-xl border border-line bg-panel">
        <div className="flex h-9 items-center gap-2 border-b border-line px-3.5 text-[13px] font-medium text-fg-2">
          <Bot size={14} className="text-merged" /> Notes for your agent
          <span className="flex-1" />
          {(notes.notes.length > 0 || local) && <CopyCommand command={notes.command} toast={toast} />}
          {lines > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => document.querySelector("[data-notes-section]")?.scrollIntoView({ block: "start", behavior: "smooth" })}
              data-tip="Jump to the notes on lines"
            >
              {plural(lines, "line note")}
            </Button>
          )}
        </div>
        {general.map((note) => (
          <NoteCard key={note.id} note={note} />
        ))}
        <div className="p-1.5">
          {adding ? (
            <Composer
              autoFocus
              inset
              placeholder="Note for your agent about the whole branch…"
              submitLabel="Save note"
              onCancel={() => setAdding(false)}
              onSubmit={async (body) => {
                await notes.add({ body });
                setAdding(false);
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="flex h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-fg-3 hover:bg-panel-2 hover:text-fg-2"
            >
              <Plus size={13} /> Add a note
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/** How the agent reads the notes. */
function CopyCommand({ command, toast }: { command: string; toast: ReturnType<typeof useToast> }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => {
        copy(command);
        toast(`Copied “${command}”`, { key: "copy" });
      }}
      data-tip="Your agent reads the notes with this"
    >
      <Copy size={12} /> {command}
    </Button>
  );
}

/** The notes on lines of the diff, all in one place, and how the agent gets them. */
export function NotesSection() {
  const notes = useNotes();
  const toast = useToast();
  const lines = notes?.notes.filter((n) => n.path) ?? [];
  if (!notes || lines.length === 0) return null;
  const open = lines.filter((n) => !n.done).length;
  const jump = (note: AgentNote) => {
    const file = note.path ? document.getElementById(fileAnchor(note.path)) : null;
    file?.scrollIntoView({ block: "start", behavior: "smooth" });
    setTimeout(() => document.querySelector(`[data-note="${note.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 450);
  };
  return (
    <section className="mt-9" data-notes-section>
      <div className="mb-3 flex h-7 items-center gap-2 text-[13px] font-medium text-fg-2">
        <Bot size={14} className="text-merged" /> Notes on lines
        <span className="font-normal text-fg-3 tabular">{open ? `${open} open` : "all done"}</span>
        <span className="flex-1" />
        <CopyCommand command={notes.command} toast={toast} />
      </div>
      <div className="overflow-hidden rounded-xl border border-line bg-panel">
        {lines.map((note) => (
          <NoteCard
            key={note.id}
            note={note}
            location={
              // Long paths give up their folders first; the file name and line stay.
              <button className="flex min-w-0 items-baseline font-mono text-[11.5px] text-fg-2 hover:text-accent" onClick={() => jump(note)} title={`${note.path}:${note.line}`}>
                {note.path!.includes("/") && <span className="truncate">{note.path!.slice(0, note.path!.lastIndexOf("/") + 1)}</span>}
                <span className="shrink-0 whitespace-nowrap">
                  {note.path!.slice(note.path!.lastIndexOf("/") + 1)}:{note.line}
                  {note.side === "LEFT" && " (old)"}
                </span>
              </button>
            }
          />
        ))}
      </div>
    </section>
  );
}
