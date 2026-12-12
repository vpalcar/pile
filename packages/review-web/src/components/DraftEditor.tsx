import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Film, X } from "lucide-react";
import type { Draft, DraftAsset } from "../api";
import { api } from "../lib/client";
import { assetReference, renderDraft, withoutPlaceholders, withoutReference } from "../lib/draft";
import { AttachButton, ACCEPT } from "./Attachments";
import { Markdown } from "./Markdown";
import { cx, useToast } from "./ui";

export type SaveState = "saved" | "saving" | "unsaved" | "failed";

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

  useEffect(() => {
    let live = true;
    api
      .draft(branch)
      .then((draft: Draft) => {
        if (!live) return;
        saved.current = latest.current = { title: draft.title, body: draft.body };
        setTitle(draft.title);
        setText(draft.body);
        setAssets(draft.assets);
        setLoaded(true);
      })
      .catch((error: Error) => live && setLoadError(error.message));
    return () => {
      live = false;
    };
  }, [branch]);

  const wanted = () => ({ title: latest.current.title, body: withoutPlaceholders(latest.current.body) });
  /** Browsers refuse a keepalive request with more than 64 KiB in flight; a bigger one goes out as a normal request. */
  const KEEPALIVE_MAX = 60_000;
  const flush = useCallback(
    (keepalive = false): Promise<void> => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      if (busy.current) return busy.current.then(() => flush(keepalive));
      // (What's sent has no "Uploading…" placeholder: that's for this page only.)
      const next = wanted();
      if (next.title === saved.current.title && next.body === saved.current.body && !failed.current) {
        stateRef.current("saved");
        return Promise.resolve();
      }
      stateRef.current("saving");
      busy.current = api
        .saveDraft(branch, next, keepalive && new Blob([JSON.stringify(next)]).size < KEEPALIVE_MAX)
        .then(() => {
          saved.current = next;
          failed.current = false;
        })
        .catch((error: Error) => {
          failed.current = true;
          stateRef.current("failed");
          toast(<span className="text-bad">Couldn't save the draft: {error.message}</span>, { key: "draft-save" });
        })
        .finally(() => {
          busy.current = null;
        });
      return busy.current.then(() => {
        if (failed.current) return;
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
    stateRef.current("unsaved");
    if (timer.current) clearTimeout(timer.current);
    // (Not mid-upload: the body holds a placeholder until the file is in.)
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS);
  };
  const setBody = (update: string | ((text: string) => string)) => {
    const body = typeof update === "function" ? update(latest.current.body) : update;
    setText(body);
    change({ body });
  };

  // The last edit goes out when the page closes or another branch opens.
  useEffect(() => {
    const closing = () => void flush(true);
    window.addEventListener("pagehide", closing);
    return () => {
      window.removeEventListener("pagehide", closing);
      void flush();
    };
  }, [flush]);

  const add = useCallback(
    (files: FileList | File[]) => {
      for (const file of Array.from(files)) {
        if (!ACCEPT.split(",").includes((file.name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase())) {
          toast(<span className="text-bad">{file.name} can't be attached: use PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM</span>, { key: "attach" });
          continue;
        }
        // A placeholder at the cursor now, the real reference once the file is in.
        const mark = `![Uploading ${file.name}…](uploading-${++seq.current})`;
        const el = input.current;
        setBody((body) => {
          const at = el && document.activeElement === el ? el.selectionStart : body.length;
          const before = body.slice(0, at);
          const lead = before && !before.endsWith("\n") ? "\n" : "";
          return `${before}${lead}${mark}\n${body.slice(at)}`;
        });
        setUploading((n) => n + 1);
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
          .finally(() => setUploading((n) => n - 1));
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
