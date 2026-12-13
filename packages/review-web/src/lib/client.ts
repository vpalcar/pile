import type { AgentNote, AutoMerge, ApiError, Attachment, Detail, Draft, DraftAsset, FileContent, Inbox, InboxItem, ItemRef, MergeRequest, MergeResult, NewNoteRequest, PRUpdate, Preferences, RepoOptions, RerunRequest, ReviewRequest, Session } from "../api";

/**
 * The server prints a URL with `#token=…`. The token moves to sessionStorage and the
 * fragment is cleared, so it doesn't linger in the address bar or history.
 */
function readToken(): string {
  const match = location.hash.match(/token=([\w-]+)/);
  if (match) {
    try {
      sessionStorage.setItem("pile-token", match[1]);
    } catch {
      // Storage may be unavailable; the token still works for this page load.
    }
    history.replaceState(null, "", location.pathname + location.search);
    return match[1];
  }
  try {
    return sessionStorage.getItem("pile-token") ?? "";
  } catch {
    return "";
  }
}

const token = readToken();

// A new link from `pile review` opened in a tab that already shows the app only
// changes the fragment; reload so the new token is picked up.
window.addEventListener("hashchange", () => {
  if (/token=/.test(location.hash)) location.reload();
});

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiError,
  ) {
    super(body.error);
  }
}

async function request<T>(method: string, path: string, body?: unknown, keepalive = false): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    keepalive,
    headers: { "x-pile-token": token, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({ error: response.statusText, code: "ERROR" }));
  if (!response.ok) throw new RequestError(response.status, data as ApiError);
  return data as T;
}

export const api = {
  hasToken: () => token.length > 0,
  session: () => request<Session>("GET", "/session"),
  /** An explicit refresh: the server reads the PR list and stacks again too. */
  refresh: () => request<{ ok: true }>("POST", "/refresh"),
  /** `fresh` skips the server's short-lived cache (explicit refreshes, after posting). */
  inbox: (fresh = false) => request<Inbox>("GET", `/inbox${fresh ? "?fresh" : ""}`),
  detail: (ref: ItemRef, fresh = false) =>
    request<Detail>(
      "GET",
      ref.kind === "pr"
        ? `/pr/${ref.number}${fresh ? "?fresh" : ""}`
        : `/branch?name=${encodeURIComponent(ref.name)}${fresh ? "&fresh" : ""}`,
    ),
  file: (ref: string, path: string, forHighlight?: { maxBytes: number; mergeBaseWith?: string }) =>
    request<FileContent>(
      "GET",
      `/file?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}${forHighlight ? `&maxBytes=${forHighlight.maxBytes}${forHighlight.mergeBaseWith ? `&mergeBaseWith=${encodeURIComponent(forHighlight.mergeBaseWith)}` : ""}` : ""}`,
    ),
  comment: (number: number, body: string, attachments?: string[]) => request<{ ok: true }>("POST", `/pr/${number}/comments`, { body, attachments }),
  /** Uploads an image or video to the local server; gh sends it to GitHub when the body is saved. */
  attach: async (file: File) => {
    const response = await fetch("/api/attachments", {
      method: "POST",
      headers: { "x-pile-token": token, "x-file-name": encodeURIComponent(file.name), "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await response.json().catch(() => ({ error: response.statusText, code: "ERROR" }));
    if (!response.ok) throw new RequestError(response.status, data as ApiError);
    return data as Attachment;
  },
  /** The draft for a local branch: title, description and files, kept on this machine. */
  draft: (branch: string) => request<Draft>("GET", `/draft?branch=${encodeURIComponent(branch)}`),
  /** (Keepalive lets the last edit out when the page is closing.) */
  saveDraft: (branch: string, draft: { title: string; body: string; base: string; id: string }, keepalive = false) => request<Draft>("PUT", `/draft?branch=${encodeURIComponent(branch)}`, draft, keepalive),
  addDraftAsset: async (branch: string, file: File) => {
    const response = await fetch(`/api/draft/assets?branch=${encodeURIComponent(branch)}`, {
      method: "POST",
      headers: { "x-pile-token": token, "x-file-name": encodeURIComponent(file.name), "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await response.json().catch(() => ({ error: response.statusText, code: "ERROR" }));
    if (!response.ok) throw new RequestError(response.status, data as ApiError);
    return data as DraftAsset;
  },
  removeDraftAsset: (branch: string, name: string) => request<Draft>("DELETE", `/draft/assets/${encodeURIComponent(name)}?branch=${encodeURIComponent(branch)}`),
  /** Where a draft's file is served (<img> and <video> can't send the token header, so it goes in the query). */
  draftAssetUrl: (branch: string, name: string) => `/api/draft/assets/${encodeURIComponent(name)}?branch=${encodeURIComponent(branch)}&token=${encodeURIComponent(token)}`,
  review: (number: number, review: ReviewRequest) => request<{ ok: true }>("POST", `/pr/${number}/reviews`, review),
  options: () => request<RepoOptions>("GET", "/options"),
  search: (q: string) => request<InboxItem[]>("GET", `/search?q=${encodeURIComponent(q)}`),
  notes: (branch: string) => request<AgentNote[]>("GET", `/notes?branch=${encodeURIComponent(branch)}`),
  addNote: (note: NewNoteRequest) => request<AgentNote>("POST", "/notes", note),
  updateNote: (id: string, change: { done?: boolean; body?: string }) => request<AgentNote>("PATCH", `/notes/${id}`, change),
  replyToNote: (id: string, body: string) => request<AgentNote>("POST", `/notes/${id}/replies`, { body }),
  removeNote: (id: string) => request<{ ok: true }>("DELETE", `/notes/${id}`),
  preferences: () => request<Preferences>("GET", "/preferences"),
  setPreferences: (change: Preferences) => request<Preferences>("PATCH", "/preferences", change),
  update: (number: number, change: PRUpdate) => request<Detail>("PATCH", `/pr/${number}`, change),
  merge: (number: number, merge: MergeRequest) => request<MergeResult>("POST", `/pr/${number}/merge`, merge),
  autoMerge: (number: number, enabled: boolean) => request<{ autoMerge: AutoMerge | null; prs?: number[] }>("POST", `/pr/${number}/auto-merge`, { enabled }),
  rerun: (number: number, rerun: RerunRequest) => request<Detail>("POST", `/pr/${number}/checks/rerun`, rerun),
};
