import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, ChevronDown, ChevronsUpDown, Copy, ExternalLink, FileCode2, Plus } from "lucide-react";
import type { AgentNote, DiffFile, InlineComment } from "../api";
import { agreesWithPatch, gapLines, gaps, languageFor, parsePatch, toSplitRows, wordDiff, type DiffLine, type Gap, type Hunk } from "../lib/diff";
import { highlightBlocks, highlightLines, type Token, highlightLinesChunked } from "../lib/highlight";
import { api } from "../lib/client";
import { copy, timeAgo } from "../lib/util";
import { Avatar, Button, buttonClass, cx, DiffStat, Pill, StatusLetter, useToast } from "./ui";
import { Composer } from "./Composer";
import { NoteCard, TargetSwitch, useNotes } from "./Notes";
import { Markdown } from "./Markdown";


/** Files longer than this are highlighted hunk by hunk (a whole one would be slow). */
const WHOLE_FILE_MAX_LINES = 3000;
const WHOLE_FILE_MAX_CHARS = 300_000;
/** The same in bytes, for the server (multi-byte text is longer in bytes). */
const WHOLE_FILE_MAX_BYTES = 2 * WHOLE_FILE_MAX_CHARS;
/** How long highlighting waits for the whole files before going hunk by hunk. */
const WHOLE_FILE_WAIT_MS = 500;
/**
 * Lines above each hunk highlighted with it, for what's open where it starts: all of
 * them (a window could start inside a docstring and get every quote after it wrong;
 * whole files are capped, so it's bounded).
 */
const HIGHLIGHT_WINDOW = Infinity;

/** The line ranges (1-based, inclusive) to highlight on one side: each hunk with a window above, joined where they meet. */
function hunkSpans(hunks: Hunk[], side: "old" | "new", window: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const h of hunks) {
    const start = side === "old" ? h.oldStart : h.newStart;
    const end = start + (side === "old" ? h.oldLines : h.newLines) - 1;
    if (end < start) continue;
    const from = Math.max(1, start - window);
    const lastSpan = spans[spans.length - 1];
    if (lastSpan && from <= lastSpan[1] + 1) lastSpan[1] = Math.max(lastSpan[1], end);
    else spans.push([from, end]);
  }
  return spans;
}

const idle = () =>
  new Promise<void>((resolve) => (typeof requestIdleCallback === "function" ? requestIdleCallback(() => resolve(), { timeout: 200 }) : setTimeout(resolve, 0)));

/** Tokens by line number for those ranges of a file; null if the highlighter can't. */
async function highlightSpans(lines: string[], spans: Array<[number, number]>, lang: string | null): Promise<Map<number, Token[]> | null> {
  const map = new Map<number, Token[]>();
  for (const [from, to] of spans) {
    // (A chunk at a time, between frames: a long file, or several near the viewport,
    // don't hold the page.)
    const tokens = await highlightLinesChunked(lines.slice(from - 1, to), lang, idle);
    if (!tokens) return null;
    tokens.forEach((t, i) => map.set(from + i, t));
  }
  return map;
}
/** Whole files read for highlighting, by commit and path (a file is the same at a commit). */
const wholeFiles = new Map<string, Promise<string[] | null>>();
function readWholeFile(sha: string, path: string, mergeBaseWith?: string): Promise<string[] | null> {
  const key = `${sha}:${mergeBaseWith ?? ""}:${path}`;
  let read = wholeFiles.get(key);
  if (!read) {
    // Read locally only, and only when small enough (see the server's file()).
    // (Too large stays so; not there (yet: a commit fetched since, say) is asked again
    // the next time the file is shown after a minute; any other failure, the next time.)
    // (One that doesn't fit is kept as nothing, not as its lines.)
    read = api.file(sha, path, { maxBytes: WHOLE_FILE_MAX_BYTES, mergeBaseWith }).then(
      ({ lines }) => (fitsWhole(lines) ? lines : null),
      (error: { status?: number }) => {
        if (error.status === 404) setTimeout(() => wholeFiles.get(key) === read && wholeFiles.delete(key), 60_000);
        else if (error.status !== 413) wholeFiles.delete(key);
        return null;
      },
    );
    // (Only commits are what they are for good: a branch name moves.)
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) && (!mergeBaseWith || /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(mergeBaseWith))) wholeFiles.set(key, read);
    if (wholeFiles.size > 60) wholeFiles.delete(wholeFiles.keys().next().value!);
  }
  return read;
}
const fitsWhole = (lines: string[]) => lines.length <= WHOLE_FILE_MAX_LINES && lines.reduce((n, l) => n + l.length + 1, 0) <= WHOLE_FILE_MAX_CHARS;


export type Side = "LEFT" | "RIGHT";
export interface PendingComment {
  id: string;
  path: string;
  line: number;
  side: Side;
  body: string;
}

interface Props {
  file: DiffFile;
  headSha: string;
  baseSha: string;
  mode: "split" | "unified";
  wrap: boolean;
  viewed: boolean;
  active: boolean;
  comments: InlineComment[];
  pending: PendingComment[];
  canComment: boolean;
  webUrl: string | null;
  onToggleViewed: () => void;
  onAddPending: (comment: Omit<PendingComment, "id">) => void;
  onRemovePending: (id: string) => void;
}

const LARGE_DIFF = 1200;
const EXPAND_STEP = 20;

export const FileDiff = memo(function FileDiff(props: Props) {
  const { file, viewed, active } = props;
  const [collapsed, setCollapsed] = useState(viewed);
  const [forceLarge, setForceLarge] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setNear] = useNearViewport(ref);
  const toast = useToast();

  // Jumping to a comment: open this file and render its diff now, however it was left.
  useEffect(() => {
    const reveal = (e: Event) => {
      if ((e as CustomEvent<{ path: string }>).detail.path !== file.path) return;
      setCollapsed(false);
      setForceLarge(true);
      setNear(true);
    };
    window.addEventListener(REVEAL_EVENT, reveal);
    return () => window.removeEventListener(REVEAL_EVENT, reveal);
  }, [file.path, setNear]);

  // Collapse when marked viewed, expand when unmarked.
  const wasViewed = useRef(viewed);
  useEffect(() => {
    if (viewed !== wasViewed.current) setCollapsed(viewed);
    wasViewed.current = viewed;
  }, [viewed]);

  const lineCount = useMemo(() => (file.patch ? file.patch.split("\n").length : 0), [file.patch]);
  const tooLarge = lineCount > LARGE_DIFF && !forceLarge;
  const slash = file.path.lastIndexOf("/");

  return (
    <div
      ref={ref}
      id={fileAnchor(file.path)}
      data-path={file.path}
      className={cx("file scroll-mt-[54px] rounded-xl border bg-panel transition-[border-color] duration-150", active ? "border-line-3" : "border-line")}
    >
      <div
        className={cx(
          // Sticks 10px under the files bar, level with the tree's filter box.
          "sticky top-[54px] z-[5] flex h-10 items-center gap-2 pl-2 pr-2",
          collapsed
            ? "rounded-xl bg-panel"
            : // While stuck, lines scroll under the header. A page-colored backdrop fills its
              // rounded corners and the 10px gap above it; the header redraws the card's border.
              cx(
                "[border-color:inherit]",
                "before:absolute before:-inset-x-px before:-top-[11px] before:bottom-0 before:-z-20 before:bg-bg",
                "after:absolute after:-inset-x-px after:-top-px after:bottom-0 after:-z-10 after:rounded-t-xl after:border after:bg-panel after:[border-color:inherit] after:border-b-line",
              ),
        )}
      >
        <Button variant="ghost" size="sm" icon onClick={() => setCollapsed((c) => !c)} aria-label={collapsed ? "Expand file" : "Collapse file"}>
          <ChevronDown size={14} className={cx("transition-transform duration-150", collapsed && "-rotate-90")} />
        </Button>
        <StatusLetter status={file.status} />
        <div className="min-w-0 truncate font-mono text-xs leading-none [direction:rtl] text-left" title={file.path}>
          <span className="[direction:ltr] [unicode-bidi:plaintext]">
            {file.previousPath && file.previousPath !== file.path && <span className="text-fg-3">{file.previousPath} → </span>}
            <span className="text-fg-3">{slash >= 0 ? file.path.slice(0, slash + 1) : ""}</span>
            {file.path.slice(slash + 1)}
          </span>
        </div>
        <DiffStat additions={file.additions} deletions={file.deletions} />
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          icon
          data-tip="Copy path"
          onClick={() =>
            copy(file.path).then(
              (ok) =>
                ok &&
                toast(
                  <>
                    <Copy size={14} className="text-fg-3" /> Copied <code>{file.path}</code>
                  </>,
                  { key: "copy" },
                ),
            )
          }
        >
          <Copy size={13} />
        </Button>
        {props.webUrl && (
          <a className={buttonClass({ variant: "ghost", size: "sm", icon: true })} data-tip="Open on GitHub" href={props.webUrl} target="_blank" rel="noreferrer">
            <ExternalLink size={13} />
          </a>
        )}
        <button
          onClick={props.onToggleViewed}
          data-tip="Mark as viewed"
          data-kbd="v"
          className={cx(
            "inline-flex h-6 items-center gap-1.5 rounded-md border pl-1.5 pr-2 text-xs font-medium leading-none transition-colors",
            viewed ? "border-ok/40 bg-ok-soft text-fg" : "border-line-2 text-fg-2 hover:border-line-3 hover:text-fg",
          )}
        >
          <span className={cx("grid size-3.5 place-items-center rounded-[4px] border-[1.5px] transition-colors", viewed ? "animate-check border-ok bg-ok text-bg" : "border-fg-3")}>
            {viewed && <CheckMark />}
          </span>
          Viewed
        </button>
      </div>
      {!collapsed &&
        (file.binary || !file.patch ? (
          <div className="flex h-14 items-center justify-center gap-2 text-[12.5px] text-fg-3">
            <FileCode2 size={16} className="shrink-0" />
            {file.binary ? "Binary file not shown" : file.status === "renamed" ? "File renamed without changes" : "This diff is too large for GitHub to show here"}
          </div>
        ) : tooLarge ? (
          <div className="flex h-14 items-center justify-center gap-3 text-[12.5px] text-fg-3">
            Large diff ({(file.additions + file.deletions).toLocaleString()} changed lines)
            <Button size="sm" onClick={() => setForceLarge(true)}>
              Load diff
            </Button>
          </div>
        ) : visible ? (
          <DiffBody {...props} />
        ) : (
          <div className="rounded-b-xl opacity-40 [background:repeating-linear-gradient(transparent_0_20px,var(--hover)_20px_21px)]" style={{ height: Math.min(lineCount, 400) * 20 }} />
        ))}
    </div>
  );
});

export const fileAnchor = (path: string) => `file-${path.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

function CheckMark() {
  return (
    <svg width="9" height="9" viewBox="0 0 12 12" aria-hidden>
      <path d="M2.5 6.5l2.3 2.3L9.5 3.8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Asks the file at `detail.path` to show its diff (expanded, rendered) so a thread can be found. */
export const REVEAL_EVENT = "pile:reveal-file";

/** Where a GitHub comment thread sits in the diff; outdated ones (no line) by their first comment. */
export const threadKey = (c: Pick<InlineComment, "side" | "line" | "id" | "inReplyTo">) => (c.line ? `${c.side}:${c.line}` : `none:${c.inReplyTo ?? c.id}`);

/** True once the element comes within ~1000px of the viewport (and stays true). */
function useNearViewport(ref: React.RefObject<HTMLElement | null>): [boolean, (near: boolean) => void] {
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !ref.current) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), {
      rootMargin: "1000px 0px",
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near, ref]);
  return [near, setNear];
}

// -----------------------------------------------------------------------------

type Row =
  | { type: "hunk"; hunk: Hunk; index: number }
  | { type: "gap"; gap: Gap; hidden: number; key: string }
  | { type: "line"; line: DiffLine }
  | { type: "thread"; side: Side; line: number };

function DiffBody(props: Props) {
  const { file, wrap, comments, pending } = props;
  const toast = useToast();
  // A whole-file addition or deletion has nothing to show on the other side.
  const mode = file.status === "added" || file.status === "removed" ? "unified" : props.mode;
  const hunks = useMemo(() => parsePatch(file.patch ?? ""), [file.patch]);
  const lang = languageFor(file.path);

  // Full file (new side), fetched when the user expands context.
  const [fileLines, setFileLines] = useState<string[] | null>(null);
  const [revealed, setRevealed] = useState<Record<string, number>>({});
  const [loadingGap, setLoadingGap] = useState<string | null>(null);

  // An added or removed file's patch is the whole file: there's no context to reveal.
  const wholeFile = file.status === "added" || file.status === "removed";
  const allGaps = useMemo(() => (wholeFile ? [] : gaps(hunks, fileLines?.length ?? null)), [hunks, fileLines, wholeFile]);

  // The whole files, for highlighting with what's above each hunk (as GitHub's view does):
  // a hunk can start inside a string or comment opened above it (a docstring's closing
  // quotes), which on its own it would read as opening one, coloring the code after it.
  // Used only where they agree with the patch (the base may have moved since the diff),
  // and only for the patch they were checked against (a push brings another).
  const [whole, setWhole] = useState<{ hunks: Hunk[]; baseSha: string; headSha: string; old: string[] | null; new: string[] | null } | null>(null);
  const wholeNow = whole && whole.hunks === hunks && whole.baseSha === props.baseSha && whole.headSha === props.headSha ? whole : null;
  // (Highlighting waits for them a moment, so code isn't colored twice.)
  // (The hunks it has waited for: a new patch waits again.)
  const [waited, setWaitedFor] = useState<Hunk[] | null>(null);
  const setWaited = (done: boolean) => setWaitedFor(done ? hunks : null);
  useEffect(() => {
    // (Nothing above the only hunk, or the patch is the whole file: hunks are enough.)
    const needless = file.status === "added" || file.status === "removed" || hunks.length === 0 || (hunks.length === 1 && hunks[0].oldStart <= 1 && hunks[0].newStart <= 1);
    setWaited(false);
    if (!lang || needless) return setWaited(true);
    let cancelled = false;
    const timer = setTimeout(() => !cancelled && setWaited(true), WHOLE_FILE_WAIT_MS);
    const { baseSha, headSha } = props;
    const read = (sha: string, path: string, side: "old" | "new") =>
      // (The base side where the diff was taken from: its merge base with the head.)
      readWholeFile(sha, path, side === "old" ? headSha : undefined).then((lines) => (lines && fitsWhole(lines) && agreesWithPatch(hunks, lines, side) ? lines : null));
    // (The base side's tokens are shown only on removed lines: none, no read.)
    const removes = hunks.some((h) => h.lines.some((l) => l.kind === "del"));
    void Promise.all([removes ? read(baseSha, file.previousPath ?? file.path, "old") : null, read(headSha, file.path, "new")]).then(([oldLines, newLines]) => {
      if (cancelled) return;
      // (Nothing to use: no new state, so nothing is highlighted again for it.)
      if (oldLines || newLines) setWhole({ hunks, baseSha, headSha, old: oldLines, new: newLines });
      setWaited(true);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hunks, lang, file.status, file.path, file.previousPath, props.baseSha, props.headSha]);

  // Context revealed before a push is the old head's: let go of it where this file
  // changed (its blob did); elsewhere it's the same file.
  useEffect(() => {
    setFileLines(null);
    setRevealed({});
  }, [file.sha]);

  // Syntax tokens: from the whole file where there is one (up to the last line the diff
  // shows; all of it once context is revealed); else each hunk on its own (the lines
  // between hunks aren't here, so a comment closed in a hidden gap mustn't color what
  // follows).
  const [tokens, setTokens] = useState<{ old: Map<number, Token[]>; new: Map<number, Token[]> }>({ old: new Map(), new: new Map() });
  useEffect(() => {
    if (waited !== hunks) return;
    let cancelled = false;
    const oldBlocks = hunks.map((h) => h.lines.filter((l) => l.kind !== "add"));
    const newBlocks = hunks.map((h) => h.lines.filter((l) => l.kind !== "del"));
    // (Revealed context: the whole file, as before, however long: the user asked to see it.)
    const revealedLines = fileLines && agreesWithPatch(hunks, fileLines, "new") ? fileLines : null;
    // Otherwise the whole file from its first line to the last hunk's end.
    const oldSource = wholeNow?.old ?? null;
    const newSource = wholeNow?.new ?? null;
    const windowed = (lines: string[] | null, side: "old" | "new") =>
      lines ? highlightSpans(lines, hunkSpans(hunks, side, HIGHLIGHT_WINDOW), lang) : Promise.resolve(null);
    // (Where there's none, or the highlighter can't do it: hunk by hunk.)
    const blocks = (b: DiffLine[][]) => highlightBlocks(b.map((lines) => lines.map((l) => l.text)), lang);
    Promise.all([windowed(oldSource, "old"), revealedLines ? highlightLines(revealedLines, lang).then((t) => t && new Map(t.map((line, i) => [i + 1, line]))) : windowed(newSource, "new")])
      .then(async ([wholeOld, wholeNew]) => [wholeOld, wholeOld ? null : await blocks(oldBlocks), wholeNew, wholeNew ? null : await blocks(newBlocks)] as const)
      .then(([wholeOld, oldTokens, wholeNew, newTokens]) => {
      if (cancelled) return;
      const oldMap = new Map<number, Token[]>(wholeOld ?? []);
      const newMap = new Map<number, Token[]>(wholeNew ?? []);
      oldTokens?.forEach((block, b) => block?.forEach((t, i) => oldMap.set(oldBlocks[b][i].oldNumber!, t)));
      newTokens?.forEach((block, b) => block?.forEach((t, i) => newMap.set(newBlocks[b][i].newNumber!, t)));
      setTokens({ old: oldMap, new: newMap });
    });
    return () => {
      cancelled = true;
    };
  }, [hunks, lang, fileLines, wholeNow, waited]);

  // A new patch: the tokens of the old one mustn't be shown on its lines meanwhile.
  useEffect(() => setTokens({ old: new Map(), new: new Map() }), [hunks]);

  const headShaRef = useRef(props.headSha);
  headShaRef.current = props.headSha;
  const expand = async (key: string, gap: Gap, all: boolean) => {
    // (The head file read for highlighting is the one wanted: no need to read it again.)
    let lines = fileLines ?? wholeNow?.new ?? null;
    if (lines && !fileLines) setFileLines(lines);
    if (!lines) {
      setLoadingGap(key);
      try {
        const asked = props.headSha;
        // (The server has taken the final newline off already: a blank last line is a line.)
        lines = (await api.file(asked, file.path)).lines;
        // (A push meanwhile: this is the old head's; let it go.)
        if (asked !== headShaRef.current) {
          setLoadingGap(null);
          return;
        }
        setFileLines(lines);
      } catch (error) {
        setLoadingGap(null);
        // (After a push it was the old head's context: nothing to say.)
        if (props.headSha !== headShaRef.current) return;
        toast(`Couldn't load more of ${file.path}: ${(error as Error).message}`, { key: "expand" });
        return;
      }
      setLoadingGap(null);
    }
    const count = gap.count ?? Math.max(0, lines.length - gap.newStart + 1);
    setRevealed((r) => ({ ...r, [key]: all ? count : Math.min(count, (r[key] ?? 0) + EXPAND_STEP) }));
  };

  // Word-level highlights for replaced lines.
  const words = useMemo(() => {
    const map = new Map<DiffLine, [number, number] | null>();
    for (const hunk of hunks) {
      for (const row of toSplitRows(hunk.lines)) {
        if (row.left && row.right && row.left.kind === "del" && row.right.kind === "add") {
          const { del, add } = wordDiff(row.left.text, row.right.text);
          map.set(row.left, del);
          map.set(row.right, add);
        }
      }
    }
    return map;
  }, [hunks]);

  // Threads: GitHub comments, pending review comments and notes for the agent, by side and line.
  const notesApi = useNotes();
  const fileNotes = useMemo(() => notesApi?.notes.filter((n) => n.path === file.path && n.line) ?? [], [notesApi?.notes, file.path]);
  const threads = useMemo(() => {
    const map = new Map<string, { comments: InlineComment[]; pending: PendingComment[]; notes: AgentNote[] }>();
    const at = (side: Side, line: number) => {
      const key = `${side}:${line}`;
      if (!map.has(key)) map.set(key, { comments: [], pending: [], notes: [] });
      return map.get(key)!;
    };
    for (const c of comments) {
      if (c.line) at(c.side, c.line).comments.push(c);
      else (map.get(threadKey(c)) ?? map.set(threadKey(c), { comments: [], pending: [], notes: [] }).get(threadKey(c))!).comments.push(c);
    }
    for (const p of pending) at(p.side, p.line).pending.push(p);
    for (const n of fileNotes) at(n.side ?? "RIGHT", n.line!).notes.push(n);
    return map;
  }, [comments, pending, fileNotes]);
  const [composerAt, setComposerAt] = useState<string | null>(null);

  // Rows in display order: gap, hunk header, lines (and threads), …, trailing gap.
  const rows = useMemo(() => {
    const result: Row[] = [];
    const gapFor = (index: number) => allGaps.find((g) => g.beforeHunk === index);
    const pushGap = (gap: Gap | undefined, trailing: boolean) => {
      if (!gap) return;
      const key = `gap-${gap.beforeHunk}`;
      const shown = revealed[key] ?? 0;
      const total = gap.count;
      const hidden = total === null ? (fileLines ? 0 : -1) : total - shown;
      if (trailing) {
        // After the last hunk: reveal from the top of the gap down.
        if (fileLines && shown > 0) gapLines(gap, fileLines, 0, shown).forEach((line) => result.push({ type: "line", line }));
        if (hidden !== 0) result.push({ type: "gap", gap, hidden, key });
      } else {
        if (hidden > 0) result.push({ type: "gap", gap, hidden, key });
        if (fileLines && shown > 0) gapLines(gap, fileLines, total! - shown, total!).forEach((line) => result.push({ type: "line", line }));
      }
    };
    hunks.forEach((hunk, index) => {
      pushGap(gapFor(index), false);
      if (!(index > 0 && revealed[`gap-${index}`] === allGaps.find((g) => g.beforeHunk === index)?.count)) {
        result.push({ type: "hunk", hunk, index });
      }
      for (const line of hunk.lines) result.push({ type: "line", line });
    });
    pushGap(gapFor(hunks.length), true);
    return result;
  }, [hunks, allGaps, revealed, fileLines]);

  // GitHub threads on lines this diff doesn't show (the code changed since): listed above it.
  const outdated = useMemo(() => {
    const shown = new Set<string>();
    for (const row of rows) {
      if (row.type !== "line") continue;
      if (row.line.kind !== "add") shown.add(`LEFT:${row.line.oldNumber}`);
      if (row.line.kind !== "del") shown.add(`RIGHT:${row.line.newNumber}`);
    }
    return [...threads].filter(([key, t]) => t.comments.length > 0 && !shown.has(key));
  }, [rows, threads]);
  const outdatedBlock = outdated.length > 0 && (
    <div className="border-b border-line bg-panel-2/60 px-3 py-2.5" data-outdated>
      <div className="mb-2 text-[12px] text-fg-3">
        {outdated.length === 1 ? "A comment" : `${outdated.length} comments`} on code that has changed since
      </div>
      <div className="flex flex-col gap-2">
        {outdated.map(([key, t]) => (
          <div key={key} data-thread={key} data-resolved={t.comments.every((c) => c.resolved) || undefined}>
            <div className="mb-1 font-mono text-[11.5px] text-fg-3">{key.startsWith("none:") ? "Outdated" : `${key.startsWith("LEFT") ? "Old" : ""} line ${key.split(":")[1]} · outdated`.trim()}</div>
            <Thread resolved={t.comments.every((c) => c.resolved)} comments={t.comments} pending={[]} notes={[]} composing={false} readOnly onCancel={() => {}} onSubmit={() => {}} onRemovePending={props.onRemovePending} />
          </div>
        ))}
      </div>
    </div>
  );

  const codeFor = (line: DiffLine) => {
    const tk = line.kind === "del" ? tokens.old.get(line.oldNumber!) : tokens.new.get(line.newNumber!);
    return <Code text={line.text} tokens={tk ?? null} range={words.get(line) ?? null} kind={line.kind} />;
  };

  // Whole-file additions and deletions have only one line-number column.
  const hideOld = mode === "unified" && file.status === "added";
  const hideNew = mode === "unified" && file.status === "removed";
  const lineNumberCell = (line: DiffLine | null, side: Side, cls = "") => {
    if ((side === "LEFT" && hideOld) || (side === "RIGHT" && hideNew)) return null;
    const number = line ? (side === "LEFT" ? line.oldNumber : line.newNumber) : null;
    const commentable =
      props.canComment && line && !line.expanded && number !== null && (side === "RIGHT" ? line.kind !== "del" : line.kind === "del" || mode === "split");
    return (
      <td className={`ln ${cls}`}>
        {number}
        {commentable && (
          <button
            className="add-comment"
            aria-label={`Comment on line ${number}`}
            // Opens on press: a focused composer elsewhere would shrink when it blurs, moving
            // the page under the pointer before a click could complete.
            onMouseDown={(e) => {
              e.preventDefault();
              setComposerAt(`${side}:${number}`);
            }}
            onClick={(e) => e.detail === 0 && setComposerAt(`${side}:${number}`)}
          >
            <Plus size={12} strokeWidth={2.75} />
          </button>
        )}
      </td>
    );
  };

  const colSpan = mode === "split" ? 5 : hideOld || hideNew ? 3 : 4;
  const threadRow = (side: Side, line: number) => {
    const key = `${side}:${line}`;
    const thread = threads.get(key);
    if (!thread && composerAt !== key) return null;
    const resolved = !!thread?.comments.length && thread.comments.every((c) => c.resolved);
    const content = (
      <Thread
        resolved={resolved}
        comments={thread?.comments ?? []}
        pending={thread?.pending ?? []}
        notes={thread?.notes ?? []}
        composing={composerAt === key}
        onCancel={() => setComposerAt(null)}
        onSubmit={async (body) => {
          if (notesApi?.target === "agent") await notesApi.add({ path: file.path, line, side, body });
          else props.onAddPending({ path: file.path, line, side, body });
          setComposerAt(null);
        }}
        onRemovePending={props.onRemovePending}
      />
    );
    // Split view: the thread sits in the half it belongs to, aligned with that side's code.
    if (mode === "split") {
      return (
        <tr key={`thread-${key}`} className="thread split-thread" data-thread={key} data-resolved={resolved || undefined}>
          <td colSpan={2}>{side === "LEFT" && content}</td>
          <td className="split-divider" />
          <td colSpan={2}>{side === "RIGHT" && content}</td>
        </tr>
      );
    }
    return (
      <tr key={`thread-${key}`} className="thread" data-thread={key} data-resolved={resolved || undefined}>
        <td colSpan={colSpan} style={{ "--gutter": hideOld || hideNew ? "60px" : "120px" } as React.CSSProperties}>
          {content}
        </td>
      </tr>
    );
  };

  const expandButton = "inline-flex h-6 items-center gap-1.5 rounded-md px-2 font-sans text-[11.5px] leading-none text-[var(--hunk-text)] hover:bg-accent-soft hover:text-accent disabled:opacity-60 [&_svg]:shrink-0";
  const gapRow = (row: Extract<Row, { type: "gap" }>) => (
    <tr className="hunk" key={row.key}>
      <td colSpan={colSpan}>
        <div className="flex h-8 items-center gap-1 px-2">
          <button className={expandButton} onClick={() => expand(row.key, row.gap, false)} disabled={loadingGap === row.key}>
            <ChevronsUpDown size={12} />
            {loadingGap === row.key
              ? "Loading…"
              : row.hidden < 0
                ? "Show more lines"
                : row.hidden <= EXPAND_STEP
                  ? `Show ${row.hidden} more line${row.hidden === 1 ? "" : "s"}`
                  : `Show ${EXPAND_STEP} more lines`}
          </button>
          {row.hidden > EXPAND_STEP && (
            <button className={expandButton} onClick={() => expand(row.key, row.gap, true)}>
              Show all {row.hidden}
            </button>
          )}
        </div>
      </td>
    </tr>
  );

  const hunkRow = (row: Extract<Row, { type: "hunk" }>) => (
    <tr className="hunk" key={`hunk-${row.index}`}>
      <td colSpan={colSpan}>
        <div className="flex h-8 items-center truncate px-3 text-[11.5px]">
          @@ -{row.hunk.oldStart},{row.hunk.oldLines} +{row.hunk.newStart},{row.hunk.newLines} @@
          <span className="ml-2 truncate text-fg-3">{row.hunk.section}</span>
        </div>
      </td>
    </tr>
  );

  if (mode === "unified") {
    return (
      <div className="overflow-x-auto rounded-b-xl">
        {outdatedBlock}
        <table className={cx("diff-table", wrap && "wrap")}>
          <colgroup>
            {!hideOld && <col style={{ width: 60 }} />}
            {!hideNew && <col style={{ width: 60 }} />}
            <col style={{ width: 18 }} />
            <col />
          </colgroup>
          <tbody>
            {rows.map((row, i) => {
              if (row.type === "hunk") return hunkRow(row);
              if (row.type === "gap") return gapRow(row);
              if (row.type !== "line") return null;
              const { line } = row;
              const side: Side = line.kind === "del" ? "LEFT" : "RIGHT";
              const number = side === "LEFT" ? line.oldNumber! : line.newNumber!;
              return (
                <Fragment key={i}>
                  <tr className={line.kind}>
                    {lineNumberCell(line, "LEFT")}
                    {lineNumberCell(line, "RIGHT")}
                    <td className="marker">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</td>
                    <td className="code">{codeFor(line)}</td>
                  </tr>
                  {threadRow(side, number)}
                  {line.kind === "context" && threadRow("LEFT", line.oldNumber!)}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  // Split view: consecutive lines between headers become side-by-side rows.
  const body: ReactNode[] = [];
  let buffer: DiffLine[] = [];
  const flush = () => {
    for (const split of toSplitRows(buffer)) {
      const { left, right } = split;
      const key = `${left?.oldNumber ?? "x"}-${right?.newNumber ?? "x"}-${body.length}`;
      body.push(
        <tr key={key}>
          {left ? lineNumberCell(left, "LEFT", left.kind) : <td className="ln empty" />}
          {left ? <td className={`code ${left.kind}`}>{codeFor(left)}</td> : <td className="empty" />}
          <td className="split-divider" />
          {right ? lineNumberCell(right, "RIGHT", right.kind) : <td className="ln empty" />}
          {right ? <td className={`code ${right.kind}`}>{codeFor(right)}</td> : <td className="empty" />}
        </tr>,
      );
      if (right) {
        const t = threadRow("RIGHT", right.newNumber!);
        if (t) body.push(t);
      }
      // The old side takes comments on removed and unchanged lines alike.
      if (left && left.kind !== "add") {
        const t = threadRow("LEFT", left.oldNumber!);
        if (t) body.push(t);
      }
    }
    buffer = [];
  };
  for (const row of rows) {
    if (row.type === "line") {
      buffer.push(row.line);
      continue;
    }
    flush();
    if (row.type === "hunk") body.push(hunkRow(row));
    if (row.type === "gap") body.push(gapRow(row));
  }
  flush();

  return (
    <div className="overflow-x-auto rounded-b-xl">
      {outdatedBlock}
      <table className="diff-table split">
        <colgroup>
          <col style={{ width: 60 }} />
          <col />
          <col style={{ width: 1 }} />
          <col style={{ width: 60 }} />
          <col />
        </colgroup>
        <tbody>{body}</tbody>
      </table>
    </div>
  );
}

/** Code with syntax colors and an optional changed-range highlight. */
function Code({ text, tokens, range, kind }: { text: string; tokens: Token[] | null; range: [number, number] | null; kind: DiffLine["kind"] }) {
  if (text === "") return <>{"​"}</>;
  // (Tokens of another text, from a highlight still on its way, aren't shown.)
  // (A CRLF line keeps its "\r" in the patch; the highlighter drops it.)
  const fits = !!tokens?.length && tokens.map((t) => t.content).join("").replace(/\r$/, "") === text.replace(/\r$/, "");
  const segments: Array<{ text: string; color?: string; light?: string }> = fits
    ? tokens!.map((t) => ({ text: t.content, color: t.dark, light: t.light }))
    : [{ text }];
  if (!range) return <>{segments.map((s, i) => <Seg key={i} {...s} />)}</>;

  const out: ReactNode[] = [];
  let offset = 0;
  const markClass = kind === "add" ? "w-add" : "w-del";
  segments.forEach((seg, i) => {
    const start = offset;
    const end = offset + seg.text.length;
    offset = end;
    const [a, b] = range;
    if (end <= a || start >= b) {
      out.push(<Seg key={i} {...seg} />);
      return;
    }
    const before = seg.text.slice(0, Math.max(0, a - start));
    const inside = seg.text.slice(Math.max(0, a - start), Math.min(seg.text.length, b - start));
    const after = seg.text.slice(Math.min(seg.text.length, b - start));
    if (before) out.push(<Seg key={`${i}a`} {...seg} text={before} />);
    out.push(
      <mark key={`${i}b`} className={markClass}>
        <Seg {...seg} text={inside} />
      </mark>,
    );
    if (after) out.push(<Seg key={`${i}c`} {...seg} text={after} />);
  });
  return <>{out}</>;
}

function Seg({ text, color, light }: { text: string; color?: string; light?: string }) {
  if (!color && !light) return <>{text}</>;
  return <span style={{ "--shiki-dark": color, "--shiki-light": light ?? color } as React.CSSProperties}>{text}</span>;
}

function Thread(props: {
  /** Resolved on GitHub: folds to one line until opened. */
  resolved?: boolean;
  /** No replies (the line isn't in the diff any more). */
  readOnly?: boolean;
  comments: InlineComment[];
  pending: PendingComment[];
  notes: AgentNote[];
  composing: boolean;
  onCancel: () => void;
  onSubmit: (body: string) => Promise<void> | void;
  onRemovePending: (id: string) => void;
}) {
  const [replying, setReplying] = useState(false);
  const [open, setOpen] = useState(false);
  const notesApi = useNotes();
  const hasComments = props.comments.length + props.pending.length + props.notes.length > 0;
  const toAgent = notesApi?.target === "agent";
  const folded = props.resolved && !open && !props.composing && props.pending.length + props.notes.length === 0;
  if (folded) {
    const authors = [...new Map(props.comments.map((c) => [c.author?.login, c.author])).values()];
    return (
      <button
        className="thread-box flex h-9 w-full max-w-[780px] items-center gap-2 rounded-[10px] border border-line bg-bg px-3 text-left text-[12px] text-fg-3 transition-colors hover:border-line-2 hover:text-fg-2"
        onClick={() => setOpen(true)}
        data-folded
      >
        <CheckCircle2 size={13} className="shrink-0 text-ok" />
        <span className="shrink-0 font-medium text-fg-2">Resolved</span>
        <span className="flex shrink-0 -space-x-1">
          {authors.slice(0, 3).map((a, i) => (
            <Avatar key={a?.login ?? i} person={a ?? null} size="sm" />
          ))}
        </span>
        <span className="min-w-0 truncate">{props.comments[0]?.bodyHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}</span>
        <span className="flex-1" />
        <span className="shrink-0">
          {props.comments.length} {props.comments.length === 1 ? "comment" : "comments"}
        </span>
      </button>
    );
  }
  return (
    <div className="thread-box max-w-[780px] animate-pop-in overflow-hidden rounded-[14px] border border-line-2 bg-bg">
      {props.comments.map((c, i) => (
        <div className="border-b border-line px-3.5 py-3 last:border-b-0" key={c.id}>
          <div className="mb-1.5 flex h-5 items-center gap-2 leading-none text-fg-3">
            <Avatar person={c.author} size="sm" />
            <b className="font-medium text-fg">{c.author?.login}</b>
            <span>{timeAgo(c.createdAt)}</span>
            {i === 0 && props.resolved && (
              <>
                <span className="flex-1" />
                <Pill tone="green">Resolved</Pill>
                <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                  Hide
                </Button>
              </>
            )}
          </div>
          <Markdown html={c.bodyHtml} />
        </div>
      ))}
      {props.pending.map((p) => (
        <div className="border-b border-line px-3.5 py-3 last:border-b-0" key={p.id}>
          <div className="mb-1.5 flex h-6 items-center gap-2 leading-none text-fg-3">
            <Pill tone="amber">Pending</Pill>
            <span>Submitted with your review</span>
            <span className="flex-1" />
            <Button variant="ghost" size="sm" onClick={() => props.onRemovePending(p.id)}>
              Remove
            </Button>
          </div>
          <div className="whitespace-pre-wrap">{p.body}</div>
        </div>
      ))}
      {props.notes.map((n) => (
        <NoteCard key={n.id} note={n} />
      ))}
      {props.composing || replying ? (
        <div className={cx("p-1.5", hasComments && "border-t border-line")}>
          <Composer
            autoFocus
            inset
            placeholder={toAgent ? "Tell your agent what to change" : "Leave a comment"}
            submitLabel={toAgent ? "Save note" : "Add to review"}
            footerStart={notesApi ? <TargetSwitch /> : undefined}
            onCancel={() => {
              setReplying(false);
              props.onCancel();
            }}
            onSubmit={async (body) => {
              await props.onSubmit(body);
              setReplying(false);
            }}
          />
        </div>
      ) : (
        hasComments &&
        !props.readOnly && (
          <div className="border-t border-line p-1.5">
            <Button variant="ghost" size="sm" onClick={() => setReplying(true)}>
              Reply…
            </Button>
          </div>
        )
      )}
    </div>
  );
}
