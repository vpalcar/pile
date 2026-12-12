import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Film, X } from "lucide-react";
import type { Draft, DraftAsset } from "../api";
import { api, RequestError } from "../lib/client";
import { assetReference, cursorAfter, placeholder, renderDraft, withoutPlaceholders, withoutReference } from "../lib/draft";
import { AttachButton, ACCEPT } from "./Attachments";
import { Markdown } from "./Markdown";
import { Button, cx, useToast } from "./ui";

export type SaveState = "saved" | "saving" | "unsaved" | "failed" | "conflict" | "kept";

/** How long typing pauses before the draft is saved. */
const AUTOSAVE_MS = 600;

/**
 * The title and description of a PR that doesn't exist yet. Every change is saved to the
 * branch's draft on this machine (and what `pile submit` opens the PR with); files go
 * into the draft's folder, where the preview reads them back from the server.
 */
export function DraftEditor({ branch, fallbackTitle, preview, onState }: { branch: string; fallbackTitle: string; preview: boolean; onState: (state: SaveState) => void }) {
  const [loaded, setLoaded] = useState(false);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [assets, setAssets] = useState<DraftAsset[]>([]);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Why this tab's text isn't saved (nothing is, until the user picks a version): another tab saved over it ("changed"), or it couldn't be saved when the tab last left ("unsaved"). */
  const [conflict, setConflict] = useState<false | "changed" | "unsaved">(false);
  const conflicted = useRef(false);
  const conflictWhy = useRef<"changed" | "unsaved">("changed");
  const input = useRef<HTMLTextAreaElement>(null);
  const toastNow = useToast();
  // (Read through refs so the flush below stays the same function: it runs when the page closes.)
  const toastRef = useRef(toastNow);
  toastRef.current = toastNow;
  const stateRef = useRef(onState);
  stateRef.current = onState;
  const toast: typeof toastNow = (...args) => toastRef.current(...args);
  const seq = useRef(0);

  // What was last sent, what is wanted next, and the save in flight (one at a time, in order).
  const saved = useRef({ title: "", body: "" });
  const latest = useRef({ title: "", body: "" });
  const busy = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failed = useRef(false);
  /** The rev of the draft this tab last loaded or saved: its saves follow that one. */
  const rev = useRef("");
  const uploads = useRef(0);

  // Text this tab couldn't save (a conflict, a failed save) when it left the draft is kept
  // in the browser, and offered again the next time the draft opens here.
  // (One entry per save id, so tabs on the same branch never overwrite each other's.)
  const stashPrefix = `pile-draft-unsaved:${branch}:`;
  type Stash = { title: string; body: string; why: "changed" | "unsaved"; id: string };
  const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  /**
   * The id the next save will carry (each save its own). Stashed text is tagged with it: the
   * save that follows sends exactly that text, so the next visit can tell whether it landed
   * (a save already in flight carries an older id, and older text).
   */
  const nextId = useRef(newId());
  /** The stash this tab brought back (its id): settled or saved, it goes, whatever was typed since. */
  const restored = useRef<string | null>(null);
  /** This tab's own entry, replaced when it stashes again. */
  const mine = useRef<string | null>(null);
  const drop = (id: string) => {
    try {
      localStorage.removeItem(stashPrefix + id);
    } catch {
      // (Storage off.)
    }
  };
  const stash = () => {
    try {
      if (mine.current && mine.current !== nextId.current) drop(mine.current);
      localStorage.setItem(stashPrefix + nextId.current, JSON.stringify({ ...wanted(), why: conflicted.current ? conflictWhy.current : "unsaved", id: nextId.current }));
      mine.current = nextId.current;
    } catch {
      // (Storage off: nothing more to do.)
    }
  };
  /** Every entry kept for this branch, oldest first. */
  const stashedAll = (): Stash[] => {
    try {
      const out: Stash[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(stashPrefix)) continue;
        const kept = JSON.parse(localStorage.getItem(key) ?? "null") as { title?: unknown; body?: unknown; why?: unknown } | null;
        if (kept && typeof kept.title === "string" && typeof kept.body === "string") {
          out.push({ title: kept.title, body: kept.body, why: kept.why === "unsaved" ? "unsaved" : "changed", id: key.slice(stashPrefix.length) });
        }
      }
      return out.sort((x, y) => x.id.localeCompare(y.id));
    } catch {
      return [];
    }
  };
  /**
   * Drops kept text once it's dealt with: `text` (saved, or chosen over it) is it, or it's
   * the one this tab brought back. Other tabs' entries are left alone.
   */
  const unstash = (text?: { title: string; body: string }) => {
    for (const kept of stashedAll()) {
      const restoredHere = restored.current !== null && kept.id === restored.current;
      if (!restoredHere && (!text || kept.title !== text.title || kept.body !== text.body)) continue;
      if (restoredHere) restored.current = null;
      drop(kept.id);
    }
  };

  /**
   * Drops kept text whose save is among the draft's last ones: it landed after all (a keepalive
   * on the way out). Done whenever a tab hears the draft, so it happens long before that id
   * ages out of the list.
   */
  const dropLanded = (saveIds: string[] | undefined) => {
    for (const kept of stashedAll()) if ((saveIds ?? []).includes(kept.id)) drop(kept.id);
  };

  /** Shows `draft` as the saved state, replacing what this tab has. */
  const adopt = (draft: Draft) => {
    saved.current = latest.current = { title: draft.title, body: draft.body };
    rev.current = draft.rev;
    failed.current = false;
    conflicted.current = false;
    setConflict(false);
    setTitle(draft.title);
    setText(draft.body);
    setAssets(draft.assets);
    stateRef.current("saved");
  };

  useEffect(() => {
    let live = true;
    api
      .draft(branch)
      .then((draft: Draft) => {
        if (!live) return;
        // Left unsaved here last time, and not what's saved: offered as this tab's version
        // (one at a time: another tab's waits for the next visit).
        adopt(draft);
        // (Its save landed after all, a keepalive on the way out, or it says what's saved: nothing to bring back.)
        dropLanded(draft.saveIds);
        for (const same of stashedAll().filter((k) => k.title === draft.title && k.body === draft.body)) drop(same.id);
        const kept = stashedAll()[0];
        if (kept) {
          restored.current = kept.id;
          // (Kept again before it's settled: this entry is replaced, not joined by a second.)
          mine.current = kept.id;
          latest.current = { title: kept.title, body: kept.body };
          setTitle(kept.title);
          setText(kept.body);
          failed.current = true;
          conflicted.current = true;
          conflictWhy.current = kept.why;
          setConflict(kept.why);
          stateRef.current(kept.why === "unsaved" ? "kept" : "conflict");
        }
        setLoaded(true);
      })
      .catch((error: Error) => live && setLoadError(error.message));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branch]);

  const wanted = () => ({ title: latest.current.title, body: withoutPlaceholders(latest.current.body) });
  /** Browsers refuse a keepalive request with more than 64 KiB in flight; a bigger one goes out as a normal request. */
  const KEEPALIVE_MAX = 60_000;
  const flush = useCallback(
    (keepalive = false): Promise<void> => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (busy.current) return busy.current.then(() => flush(keepalive));
      // (Kept as typed, unsaved, until the user picks which version stays.)
      if (conflicted.current) return Promise.resolve();
      // (What's sent has no "Uploading…" placeholder: that's for this page only.)
      const next = wanted();
      if (next.title === saved.current.title && next.body === saved.current.body && !failed.current) {
        stateRef.current("saved");
        return Promise.resolve();
      }
      stateRef.current("saving");
      const sent = { ...next, base: rev.current, id: nextId.current };
      nextId.current = newId();
      busy.current = api
        .saveDraft(branch, sent, keepalive && new Blob([JSON.stringify(sent)]).size < KEEPALIVE_MAX)
        .then((draft) => {
          saved.current = next;
          rev.current = draft.rev;
          failed.current = false;
          unstash(next);
          dropLanded(draft.saveIds);
        })
        .catch((error: Error) => {
          failed.current = true;
          if (error instanceof RequestError && error.status === 409) {
            conflicted.current = true;
            conflictWhy.current = "changed";
            setConflict("changed");
            stateRef.current("conflict");
            return;
          }
          stateRef.current("failed");
          toast(<span className="text-bad">Couldn't save the draft: {error.message}</span>, { key: "draft-save" });
        })
        .finally(() => {
          busy.current = null;
        });
      return busy.current.then(() => {
        if (failed.current || conflicted.current) return;
        // Typed meanwhile: the next save follows.
        const now = wanted();
        if (now.title !== saved.current.title || now.body !== saved.current.body) return flush(keepalive);
        stateRef.current("saved");
      });
    },
    [branch],
  );

  const change = (next: { title?: string; body?: string }) => {
    latest.current = { ...latest.current, ...next };
    // (Nothing is saved until the conflict is settled: it keeps saying so.)
    stateRef.current(conflicted.current ? (conflictWhy.current === "unsaved" ? "kept" : "conflict") : "unsaved");
    if (timer.current) clearTimeout(timer.current);
    // (Not mid-upload: the body holds a placeholder until the file is in.)
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS);
  };
  /** Where the cursor goes once a change made here (not typed) is on screen: React would put it at the end. */
  const cursor = useRef<[number, number] | null>(null);
  const setBody = (update: string | ((text: string) => string)) => {
    const before = latest.current.body;
    const body = typeof update === "function" ? update(before) : update;
    const el = input.current;
    // (From a position still waiting to be shown, if there is one: the textarea doesn't have it yet.)
    const [start, end] = cursor.current ?? (el ? [el.selectionStart, el.selectionEnd] : [0, 0]);
    cursor.current = typeof update === "function" && el && document.activeElement === el ? (cursorAfter(before, body, start, end) ?? cursor.current) : null;
    setText(body);
    change({ body });
  };
  useLayoutEffect(() => {
    const el = input.current;
    if (!cursor.current || !el) return;
    el.setSelectionRange(...cursor.current);
    cursor.current = null;
  }, [text]);

  // The last edit goes out when the page closes or another branch opens, and when the tab is
  // left; a tab coming back shows what another tab saved meanwhile, unless it has edits of its own.
  useEffect(() => {
    const unsavedText = () => failed.current || conflicted.current || wanted().title !== saved.current.title || wanted().body !== saved.current.body;
    const closing = () => {
      if (unsavedText()) stash();
      void flush(true);
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") return void flush(true);
      const clean = () =>
        !busy.current && !timer.current && !failed.current && !conflicted.current && uploads.current === 0 && latest.current.title === saved.current.title && latest.current.body === saved.current.body;
      if (!clean()) return;
      api
        .draft(branch)
        .then((draft) => {
          dropLanded(draft.saveIds);
          if (clean() && (draft.rev !== rev.current || draft.title !== saved.current.title || draft.body !== saved.current.body)) adopt(draft);
          else if (clean()) setAssets(draft.assets);
        })
        .catch(() => {});
    };
    // Closing with something not yet saved (typing, a file going up, a save refused) asks
    // first: what can't be saved on the way out would be gone.
    const leaving = (e: BeforeUnloadEvent) => {
      const unsaved = !!busy.current || !!timer.current || failed.current || conflicted.current || uploads.current > 0;
      if (unsaved || latest.current.title !== saved.current.title || withoutPlaceholders(latest.current.body) !== saved.current.body) e.preventDefault();
    };
    window.addEventListener("beforeunload", leaving);
    window.addEventListener("pagehide", closing);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", visibility);
    return () => {
      window.removeEventListener("beforeunload", leaving);
      window.removeEventListener("pagehide", closing);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", visibility);
      // (Another branch opened: kept here until saved, which a conflict holds back.)
      if (unsavedText()) stash();
      void flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flush, branch]);

  /** The conflict, settled: `theirs` loads the other version; otherwise this tab's text is saved over it. */
  const settle = async (theirs: boolean) => {
    try {
      const draft = await api.draft(branch);
      if (theirs) {
        // This tab's text, chosen against: no longer kept. Files added here meanwhile keep
        // their references (and those still going up, their place).
        unstash(wanted());
        const mine = latest.current.body;
        const names = new Set(draft.assets.map((a) => a.name));
        const carried = [...mine.matchAll(/!?\[[^\]\n]*\]\(\.\/([^)\s]+)\)/g)].filter((m) => names.has(m[1]) && !draft.body.includes(`(./${m[1]})`)).map((m) => m[0]);
        const pending = mine.match(/!\[Uploading [^\]\n]*\]\(uploading-\d+\)/g) ?? [];
        adopt(draft);
        const extra = [...carried, ...pending];
        if (extra.length > 0) setBody((body) => `${body}${body && !body.endsWith("\n") ? "\n" : ""}${extra.join("\n")}\n`);
        return;
      }
      rev.current = draft.rev;
      setAssets(draft.assets);
      conflicted.current = false;
      setConflict(false);
      failed.current = true;
      await flush();
    } catch (error) {
      toast(<span className="text-bad">{(error as Error).message}</span>, { key: "draft-save" });
    }
  };

  const add = useCallback(
    (files: FileList | File[]) => {
      // Several files at once go in one after another at the cursor (it is read once: the
      // textarea doesn't show the first placeholder yet when the second goes in).
      const el = input.current;
      let at: number | null = null;
      for (const file of Array.from(files)) {
        if (!ACCEPT.split(",").includes((file.name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase())) {
          toast(<span className="text-bad">{file.name} can't be attached: use PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM</span>, { key: "attach" });
          continue;
        }
        // A placeholder at the cursor now, the real reference once the file is in.
        const mark = placeholder(file.name, ++seq.current);
        setBody((body) => {
          const from = at ?? (el && document.activeElement === el ? el.selectionStart : body.length);
          const before = body.slice(0, from);
          const lead = before && !before.endsWith("\n") ? "\n" : "";
          at = from + lead.length + mark.length + 1;
          return `${before}${lead}${mark}\n${body.slice(from)}`;
        });
        setUploading((n) => n + 1);
        uploads.current++;
        api
          .addDraftAsset(branch, file)
          .then((asset) => {
            setAssets((all) => [...all, asset]);
            setBody((body) => body.replace(mark, () => assetReference(asset, file.name.replace(/\.[^.]+$/, ""))));
          })
          .catch((error: Error) => {
            setBody((body) => body.replace(`${mark}\n`, "").replace(mark, ""));
            toast(<span className="text-bad">{error.message}</span>, { key: "attach" });
          })
          .finally(() => {
            uploads.current--;
            setUploading((n) => n - 1);
          });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [branch],
  );

  const remove = async (asset: DraftAsset) => {
    try {
      await api.removeDraftAsset(branch, asset.name);
      setAssets((all) => all.filter((a) => a.name !== asset.name));
      setBody((body) => withoutReference(body, asset.name));
    } catch (error) {
      toast(<span className="text-bad">{(error as Error).message}</span>, { key: "attach" });
    }
  };

  const names = useMemo(() => assets.map((a) => a.name), [assets]);
  const html = useMemo(() => (preview ? renderDraft(text, names, (name) => api.draftAssetUrl(branch, name)) : ""), [preview, text, names, branch]);

  if (loadError) return <div className="rounded-xl border border-line bg-panel px-4 py-3.5 text-bad">Couldn't open the draft: {loadError}</div>;
  if (!loaded) return <div className="h-40 animate-pulse rounded-xl border border-line bg-panel" aria-label="Loading the draft" />;

  return (
    <div
      className={cx("rounded-xl border border-line-2 bg-panel focus-within:border-accent", dragging && "border-accent shadow-[0_0_0_3px_var(--accent-soft)]")}
      data-draft-editor
      onPaste={(e) => {
        if (e.clipboardData.files.length === 0) return;
        e.preventDefault();
        add(e.clipboardData.files);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        setDragging(false);
        add(e.dataTransfer.files);
      }}
    >
      {conflict && (
        <div className="flex flex-wrap items-center gap-2 rounded-t-xl border-b border-line bg-panel-2 px-4 py-2.5 text-[13px]" role="alert" data-draft-conflict>
          <span className="mr-auto text-fg">
            {conflict === "unsaved" ? "This text wasn't saved when the draft was last left here." : "This draft was changed in another tab or window."} Which version stays?
          </span>
          <Button size="sm" onClick={() => void settle(false)} data-draft-keep-mine>
            Keep this one
          </Button>
          <Button size="sm" onClick={() => void settle(true)} data-draft-load-theirs>
            {conflict === "unsaved" ? "Load the saved one" : "Load the other one"}
          </Button>
        </div>
      )}
      {preview ? (
        <div className="px-4 py-3.5" data-draft-preview>
          <h3 className="mb-3 text-[15px] font-semibold text-fg">{title.trim() || fallbackTitle}</h3>
          {text.trim() ? <Markdown html={html} /> : <span className="text-fg-3">No description provided.</span>}
        </div>
      ) : (
        <>
          <input
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              change({ title: e.target.value });
            }}
            spellCheck
            placeholder={fallbackTitle}
            aria-label="Title"
            maxLength={256}
            className="block w-full rounded-t-xl border-b border-line bg-transparent px-4 py-2.5 text-[14px] font-medium text-fg outline-none placeholder:text-fg-4"
            data-draft-title
          />
          <textarea
            ref={input}
            value={text}
            onChange={(e) => setBody(e.target.value)}
            spellCheck
            placeholder="Describe the change, in markdown"
            aria-label="Description, in markdown"
            className="block min-h-40 w-full resize-y bg-transparent px-4 py-3.5 font-mono text-[12.5px] leading-relaxed text-fg outline-none placeholder:text-fg-4"
            data-draft-body
          />
        </>
      )}
      {(assets.length > 0 || uploading > 0) && (
        <div className="flex flex-wrap gap-2 px-3 pb-2.5" data-attachments>
          {assets.map((asset) => {
            const url = api.draftAssetUrl(branch, asset.name);
            return (
              <span key={asset.name} className="group relative block size-16 overflow-hidden rounded-lg border border-line bg-panel-2" title={asset.name} data-attachment={asset.name}>
                {asset.kind === "image" ? (
                  <img src={url} alt="" className="size-full object-cover" />
                ) : (
                  <>
                    <video src={url} muted preload="metadata" className="size-full object-cover" />
                    <Film size={14} className="absolute bottom-1 left-1 text-white drop-shadow" />
                  </>
                )}
                <button
                  className="absolute right-0.5 top-0.5 grid size-5 place-items-center rounded-full bg-black/60 text-white opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => void remove(asset)}
                  aria-label={`Remove ${asset.name}`}
                >
                  <X size={11} />
                </button>
              </span>
            );
          })}
          {Array.from({ length: uploading }, (_, i) => (
            <span key={`up-${i}`} className="block size-16 animate-pulse rounded-lg border border-dashed border-line-2 bg-panel-2" aria-label="Adding" />
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 border-t border-line px-3 py-2">
        <AttachButton attachments={{ add }} />
        <span className="text-[12px] text-fg-3">Markdown · paste or drop images and videos · saved here until you run <code>pile submit</code></span>
      </div>
    </div>
  );
}
