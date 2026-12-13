// Serves the built app (dist/) with fixture data instead of GitHub, for tests.
// Writes are recorded and exposed at /__calls; /__state changes behavior.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
const signed = (jwt) => {
  try {
    return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString());
  } catch {
    return {};
  }
};
import { branchDetail, detailFor, fileContents, inbox, options, partialInbox, session } from "./fixtures.mjs";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
export const TOKEN = "test-token";
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

export function startMockServer(port = 0) {
  const state = { calls: [], inboxRequests: 0, down: false, delayMs: 120, edits: {}, preferences: {}, notes: [], reviewed: new Set(), served: {}, drafts: {}, revs: 0 };
  // Like GitHub: once you've reviewed a PR you're no longer a requested reviewer.
  const withReviews = (data) =>
    state.reviewed.size === 0
      ? data
      : {
          ...data,
          groups: data.groups.map((g) => {
            const moved = data.groups.find((x) => x.id === "needs_review").items.filter((i) => state.reviewed.has(i.ref.number));
            if (g.id === "needs_review") return { ...g, items: g.items.filter((i) => !state.reviewed.has(i.ref.number)) };
            if (g.id === "others") return { ...g, items: [...moved, ...g.items] };
            return g;
          }),
        };
  // Edits made through the app, layered over the fixtures.
  // Edits show on the PR itself and on its entry in every stack that lists it.
  // /__state?autoMergeOff=N: the repository doesn't allow auto-merge (#N's page says so);
  // /__state?dirty=N: #N has merge conflicts.
  const withEdits = (detail) =>
    detail && {
      ...detail,
      ...(state.dirty === detail.number ? { mergeableState: "dirty" } : {}),
      ...(state.autoMergeOff === detail.number && detail.merge ? { merge: { ...detail.merge, auto: { possible: false, reason: "Merge when ready is off for this repository (Settings → General → Allow auto-merge)", explain: true } } } : {}),
      // (/__state?rebase113=true: #113's head and base moved; report.py's patch is the same.)
      ...(state.rebase113 && detail.number === 113 && { headSha: "head113b", baseSha: "base113b", files: detail.files.map((f) => (f.path === "scripts/report.py" ? { ...f, sha: "report-v3" } : f)) }),
      // (/__state?push113=true: #113's head moved; report.py didn't change.)
      ...(state.push113 && detail.number === 113 && { headSha: "head113c" }),
      // (/__state?midPush113=true: read mid-push: report.py's entry (blob "a…") is the new
      // head's, the head still the old one, whose file (blob "b…") agrees with the patch.)
      ...(state.midPush113 && detail.number === 113 && { files: detail.files.map((f) => (f.path === "scripts/report.py" ? { ...f, sha: `${"a".repeat(40)}:${f.patch.length}` } : f)) }),
      ...state.edits[detail.number],
      stack: detail.stack.map((e) => (e.ref.kind === "pr" && state.edits[e.ref.number]?.state ? { ...e, state: state.edits[e.ref.number].state } : e)),
    };
  // Like the real server, a page once served is answered from its cache until asked `?fresh`.
  const cachedDetail = (number, fresh) => {
    // /__state?refreshing=N: the next read of #N is the cached copy, marked as being refreshed
    // (as the server does while it reads a fresh one); the read after that is fresh.
    if (!fresh && state.refreshing === number && state.served[number]) {
      state.refreshing = null;
      const stale = state.served[number];
      delete state.served[number];
      return { ...stale, refreshing: true };
    }
    if (!fresh && state.served[number]) return state.served[number];
    const detail = withEdits(detailFor(number));
    if (detail) state.served[number] = detail;
    return detail;
  };
  // /__state?video=SECONDS: #103's description has a video, newly signed on every read
  // (as GitHub's bodyHTML is), each signature good for SECONDS.
  const withVideo = (detail, origin, req) => {
    if (!detail || detail.number !== 103 || !state.video || req.method !== "GET") return detail;
    // (/__state?expireNext=true: the next read's signatures have already run out, as on a
    // page shown from a cache older than five minutes.)
    const ttl = state.expireNext ? -60 : Number(state.video);
    state.expireNext = false;
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + ttl, n: (state.signed = (state.signed ?? 0) + 1) })).toString("base64url");
    const src = `${origin}/media/clip.mp4?jwt=h.${payload}.s`;
    const pic = `${origin}/media/pic.png?jwt=h.${payload}.s`;
    return {
      ...detail,
      bodyHtml: `<p>Recording:</p><video src="${src}" controls muted playsinline data-test-video></video><p><a href="${pic}" data-test-link><img src="${pic}" alt="screenshot" data-test-image></a></p><picture><source srcset="${pic}" media="(min-width: 1px)"><img src="${pic}" alt="themed" data-test-picture></picture>`,
    };
  };
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => resolve(data ? JSON.parse(data) : {}));
    });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;

    if (path === "/__calls") return json(res, 200, state.calls);
    if (path === "/__notes-reads") return json(res, 200, { started: state.notesReadsStarted ?? 0 });
    if (path === "/__media") return json(res, 200, { requests: state.mediaRequests ?? 0, rejected: state.mediaRejected ?? 0, picRequests: state.picRequests ?? 0, picRejected: state.picRejected ?? 0 });
    // A video behind a short-lived signature, as GitHub serves private repos' uploads: a
    // jwt whose exp has passed gets 403, and responses come in small ranges so playback
    // keeps asking for more (like a large file does).
    if (path === "/media/pic.png") {
      const { exp, n } = signed(url.searchParams.get("jwt"));
      state.picRequests = (state.picRequests ?? 0) + 1;
      // (/__state?picDown=true: GitHub's down: good signatures fail too.)
      if (state.picDown) {
        res.writeHead(503, { "content-type": "text/plain" });
        return res.end("Unavailable");
      }
      if (!exp || exp * 1000 < Date.now() || n <= (state.revokedUpTo ?? 0)) {
        state.picRejected = (state.picRejected ?? 0) + 1;
        res.writeHead(403, { "content-type": "text/plain" });
        return res.end("Signature expired");
      }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      return res.end(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "media", "pic.png")));
    }
    if (path === "/media/clip.mp4") {
      // (/__state?revoke=1: every signature handed out so far has run out.)
      const { exp, n } = signed(url.searchParams.get("jwt"));
      state.mediaRequests = (state.mediaRequests ?? 0) + 1;
      if (!exp || exp * 1000 < Date.now() || n <= (state.revokedUpTo ?? 0)) {
        state.mediaRejected = (state.mediaRejected ?? 0) + 1;
        res.writeHead(403, { "content-type": "text/plain" });
        return res.end("Signature expired");
      }
      // A slow link: the whole clip takes longer to arrive than a signature lasts.
      await new Promise((r) => setTimeout(r, 700));
      const video = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "media", "clip.mp4"));
      const [, from = "", to = ""] = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "") ?? [];
      // ("bytes=-N" is the last N bytes, where an MP4 may keep its index.)
      const start = from === "" && to !== "" ? Math.max(0, video.length - Number(to)) : Number(from || 0);
      if (start >= video.length) {
        res.writeHead(416, { "content-range": `bytes */${video.length}` });
        return res.end();
      }
      const end = Math.min(from === "" && to !== "" ? video.length - 1 : to ? Number(to) : video.length - 1, start + 24_000, video.length - 1);
      res.writeHead(206, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${video.length}`, "content-length": end - start + 1 });
      return res.end(video.subarray(start, end + 1));
    }
    // Plays the agent: what `pile notes done <id> -m "..."` writes.
    if (path === "/__agent-reply") {
      const note = state.notes.find((n) => n.id === url.searchParams.get("id")) ?? state.notes.at(-1);
      (note.replies ??= []).push({ author: "agent", body: url.searchParams.get("body") ?? "Done.", createdAt: new Date().toISOString() });
      if (url.searchParams.has("done")) note.done = true;
      return json(res, 200, note);
    }
    // Puts a PR's description back as the fixtures have it.
    if (path === "/__undo-description") {
      const edit = state.edits[Number(url.searchParams.get("pr"))];
      if (edit) {
        delete edit.body;
        delete edit.bodyHtml;
      }
      return json(res, 200, { ok: true });
    }
    // Turns auto-merge on for a PR as if it had been done elsewhere (/__auto-merge?pr=N).
    if (path === "/__auto-merge") {
      const n = Number(url.searchParams.get("pr"));
      (state.edits[n] ??= {}).autoMerge = { method: "squash", enabledBy: "alice", enabledAt: new Date().toISOString() };
      delete state.served[n];
      return json(res, 200, { ok: true });
    }
    if (path === "/__state") {
      Object.assign(state, Object.fromEntries([...url.searchParams].map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : Number.isNaN(Number(v)) ? v : Number(v)])));
      // (revoke: every signature handed out so far runs out, now.)
      if (url.searchParams.has("revoke")) state.revokedUpTo = state.signed ?? 0;
      // (#113's head moving or moving back: its page isn't answered from the cache.)
      if (url.searchParams.has("rebase113") || url.searchParams.has("push113") || url.searchParams.has("midPush113") || url.searchParams.has("headUnread113")) delete state.served[113];
      if (url.searchParams.has("reset")) Object.assign(state, { calls: [], inboxRequests: 0, down: false, edits: {}, autoMergeRefused: false, fileDown: false, notes: [], reviewed: new Set(), served: {}, drafts: {}, video: 0, revokedUpTo: 0, expireNext: false, inboxVariant: "", autoMergeOff: 0, dirty: 0, notesReadDelay: 0, notesReadsStarted: 0, rebase113: false, push113: false, fileDelayMs: 0, picDown: false, midPush113: false, headUnread113: false, draftSaveDelayMs: 0 });
      return json(res, 200, { ok: true });
    }

    if (path.startsWith("/api/")) {
      if (state.down) return json(res, 503, { error: "Down", code: "DOWN" });
      const api = path.slice(4);
      // (A draft's file is read by <img> and <video>, which can't send the header.)
      const fileRead = req.method === "GET" && api.startsWith("/draft/assets/");
      if (req.headers["x-pile-token"] !== TOKEN && !(fileRead && url.searchParams.get("token") === TOKEN)) return json(res, 401, { error: "Missing or wrong token", code: "UNAUTHORIZED" });
      await new Promise((r) => setTimeout(r, state.delayMs));
      let m;
      if (api === "/session") return json(res, 200, session);
      if (api === "/refresh" && req.method === "POST") {
        state.calls.push({ type: "refresh" });
        state.served = {};
        return json(res, 200, { ok: true });
      }
      if (api === "/inbox") {
        state.inboxRequests++;
        const raw = withReviews(state.inboxRequests === 1 && !url.searchParams.has("fresh") ? partialInbox() : inbox);
        // Edits show on inbox rows too, as on the server.
        const body = {
          ...raw,
          groups: raw.groups.map((g) => ({
            ...g,
            items: g.items.map((i) => {
              // (/__state?inboxLag=N: the inbox hasn't caught up with #N's edits yet.)
              const edit = i.ref.kind === "pr" && state.inboxLag !== i.ref.number ? state.edits[i.ref.number] : undefined;
              const row = edit?.state ? { ...i, state: edit.state, updatedAt: edit.updatedAt ?? i.updatedAt } : i;
              return i.ref.kind === "pr" && state.edits[i.ref.number]?.autoMerge ? { ...row, autoMerge: true } : row;
            }),
          })),
        };
        // /__state?emptyGroups=mine,local: those groups come back empty.
        const empty = String(state.emptyGroups ?? "").split(",");
        return json(res, 200, { ...body, groups: body.groups.map((g) => (empty.includes(g.id) ? { ...g, items: [] } : g)) });
      }
      if ((m = api.match(/^\/pr\/(\d+)$/))) {
        // (The video is signed anew on every read, cached page or not, as GitHub's would be
        // on the server's own reads.)
        const detail = withVideo(cachedDetail(Number(m[1]), url.searchParams.has("fresh") || req.method === "PATCH"), `http://${req.headers.host}`, req);
        if (detail && req.method === "PATCH") {
          const change = await readBody(req);
          state.calls.push({ type: "update", pr: detail.number, ...change });
          if (JSON.stringify(change).includes("fail")) return json(res, 422, { error: "Reviews may only be requested from collaborators", code: "GITHUB_422" });
          const person = (login) => options.people.find((p) => p.login === login) ?? { login, avatarUrl: null };
          const edit = (state.edits[detail.number] ??= {});
          if (change.reviewers) {
            const { add = [], remove = [] } = change.reviewers;
            edit.reviewers = [...detail.reviewers.filter((r) => !remove.includes(r.person.login) && !add.includes(r.person.login)), ...add.map((l) => ({ person: person(l), state: "requested" }))];
          }
          if (change.assignees) {
            const { add = [], remove = [] } = change.assignees;
            edit.assignees = [...detail.assignees.filter((a) => !remove.includes(a.login)), ...add.map(person)];
          }
          if (change.labels) edit.labels = change.labels.map((name) => options.labels.find((l) => l.name === name) ?? { name, color: "ededed", description: null });
          if (change.draft !== undefined) {
            edit.state = change.draft ? "draft" : "open";
            edit.updatedAt = new Date().toISOString();
          }
          if (change.title !== undefined) edit.title = change.title;
          if (change.body !== undefined) {
            if (change.attachments?.length) change.body = change.body.replace(/\]\(\.\/([^)]+)\)/g, "](https://github.com/user-attachments/assets/$1)");
            edit.body = change.body;
            edit.bodyHtml = change.body.trim() ? change.body.split(/\n{2,}/).map((p) => `<p>${p.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`).join("") : null;
          }
          return json(res, 200, cachedDetail(detail.number, true));
        }
        return detail ? json(res, 200, detail) : json(res, 404, { error: `Pull request #${m[1]} doesn't exist`, code: "PR_NOT_FOUND" });
      }
      if (api === "/options") return json(res, 200, options);
      // A local branch's draft PR: kept here (the real server keeps it under .pile/drafts).
      if (api.startsWith("/draft")) {
        const branch = url.searchParams.get("branch");
        const draft = (state.drafts[branch] ??= { title: "", body: "", assets: [], files: {}, updatedAt: null, rev: "" });
        const view = () => ({ title: draft.title, body: draft.body, assets: draft.assets, updatedAt: draft.updatedAt, rev: draft.rev, saveIds: draft.saveIds ?? [] });
        let file;
        if (api === "/draft" && req.method === "GET") return json(res, 200, view());
        if (api === "/draft" && req.method === "PUT") {
          const change = await readBody(req);
          // (Like the real store: a save over a rev it hasn't seen is refused.)
          if (typeof change.base === "string" && change.base !== draft.rev && draft.rev !== "" && (change.title !== draft.title || change.body !== draft.body)) {
            state.calls.push({ type: "draft-conflict", branch, title: change.title, body: change.body });
            return json(res, 409, { error: "This draft was changed in another tab or window", code: "DRAFT_CHANGED" });
          }
          Object.assign(draft, { title: change.title, body: change.body, updatedAt: new Date().toISOString(), rev: `r${++state.revs}`, saveIds: [...(draft.saveIds ?? []), ...(typeof change.id === "string" ? [change.id] : [])].slice(-50) });
          state.calls.push({ type: "draft", branch, title: change.title, body: change.body });
          // (/__state?draftSaveDelayMs=N: the save is stored at once but answered late, as one in flight.)
          if (state.draftSaveDelayMs) await new Promise((r) => setTimeout(r, state.draftSaveDelayMs));
          return json(res, 200, view());
        }
        if (api === "/draft/assets" && req.method === "POST") {
          const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
          const ext = (name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
          if (![".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp4", ".mov", ".webm"].includes(ext)) return json(res, 415, { error: `${name} can't be attached: use PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM`, code: "UNSUPPORTED_ATTACHMENT" });
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          const asset = { name: `${name.slice(0, -ext.length).replace(/[^a-zA-Z0-9._-]+/g, "-")}-${draft.assets.length + 1}${ext}`, kind: [".mp4", ".mov", ".webm"].includes(ext) ? "video" : "image", size: bytes.length };
          draft.assets.push(asset);
          draft.files[asset.name] = bytes;
          state.calls.push({ type: "draft-asset", branch, ...asset });
          return json(res, 201, asset);
        }
        if ((file = api.match(/^\/draft\/assets\/([^/]+)$/))) {
          const name = decodeURIComponent(file[1]);
          if (!draft.files[name]) return json(res, 404, { error: "That file isn't in this draft", code: "ASSET_NOT_FOUND" });
          if (req.method === "DELETE") {
            draft.assets = draft.assets.filter((a) => a.name !== name);
            delete draft.files[name];
            return json(res, 200, view());
          }
          res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
          return res.end(draft.files[name]);
        }
      }
      // Uploads wait here; a body that refers to them gets GitHub-style asset URLs on save.
      if (api === "/attachments" && req.method === "POST") {
        const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
        let size = 0;
        for await (const chunk of req) size += chunk.length;
        const ext = (name.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
        if (![".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp4", ".mov", ".webm"].includes(ext)) {
          return json(res, 415, { error: `${name} can't be attached: use PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM`, code: "UNSUPPORTED_ATTACHMENT" });
        }
        const id = `a${(state.attachments = (state.attachments ?? 0) + 1)}`;
        const attachment = { id, name: `${name.slice(0, -ext.length).replace(/[^a-zA-Z0-9._-]+/g, "-")}-${id}${ext}`, kind: [".mp4", ".mov", ".webm"].includes(ext) ? "video" : "image", size };
        state.calls.push({ type: "attachment", ...attachment });
        return json(res, 201, attachment);
      }
      // GitHub's search across the repo: here, one PR that isn't in the inbox at all.
      if (api === "/search") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        state.calls.push({ type: "search", q });
        const flaky = { ref: { kind: "pr", number: 150 }, id: "pr-150", title: "Flaky e2e on Safari", branch: "ci/safari-flake", base: "main", author: { login: "zoe", avatarUrl: null }, state: "open", updatedAt: new Date().toISOString(), additions: null, deletions: null, reviewDecision: null, checks: null, stack: null, local: null, url: "https://github.com/acme/web/pull/150", comments: 0 };
        return json(res, 200, "safari".includes(q) || q.includes("safari") ? [flaky] : []);
      }
      if (api === "/notes" && req.method === "GET") {
        // The file is read now; the answer can take a while (/__state?notesReadDelay=MS),
        // so a write can land in between, as with a slow disk or a busy server.
        const read = JSON.parse(JSON.stringify(state.notes.filter((n) => n.branch === url.searchParams.get("branch"))));
        if (state.notesReadDelay) {
          state.notesReadsStarted = (state.notesReadsStarted ?? 0) + 1;
          await new Promise((r) => setTimeout(r, state.notesReadDelay));
        }
        return json(res, 200, read);
      }
      if (api === "/notes" && req.method === "POST") {
        const body = await readBody(req);
        state.calls.push({ type: "note", ...body });
        if (!body.body?.trim()) return json(res, 400, { error: "A note needs some text", code: "EMPTY_NOTE" });
        const detail = body.ref.kind === "pr" ? detailFor(body.ref.number) : branchDetail(body.ref.name);
        const note = {
          id: Math.random().toString(16).slice(2, 8),
          branch: detail.branch,
          pr: detail.number,
          path: body.path ?? null,
          line: body.line ?? null,
          side: body.path ? (body.side ?? "RIGHT") : null,
          commit: detail.headSha,
          code: [],
          codeStart: null,
          body: body.body.trim(),
          createdAt: new Date().toISOString(),
          done: false,
        };
        state.notes.push(note);
        return json(res, 201, note);
      }
      if (req.method === "POST" && (m = api.match(/^\/notes\/([0-9a-f]+)\/replies$/))) {
        const note = state.notes.find((n) => n.id === m[1]);
        const { body } = await readBody(req);
        state.calls.push({ type: "note-reply", id: m[1], body });
        (note.replies ??= []).push({ author: "reviewer", body, createdAt: new Date().toISOString() });
        note.done = false; // a follow-up reopens the note
        return json(res, 201, note);
      }
      if ((m = api.match(/^\/notes\/([0-9a-f]+)$/))) {
        const note = state.notes.find((n) => n.id === m[1]);
        if (!note) return json(res, 404, { error: `No note with id ${m[1]}`, code: "NOTE_NOT_FOUND" });
        if (req.method === "DELETE") {
          state.notes = state.notes.filter((n) => n !== note);
          return json(res, 200, { ok: true });
        }
        const change = await readBody(req);
        state.calls.push({ type: "note-edit", id: m[1], ...change });
        if (change.body !== undefined && !change.body.trim()) return json(res, 400, { error: "A note needs some text", code: "EMPTY_NOTE" });
        Object.assign(note, change, change.body !== undefined && { body: change.body.trim(), done: false });
        return json(res, 200, note);
      }
      if (api === "/preferences" && req.method === "PATCH") {
        Object.assign(state.preferences, await readBody(req));
        return json(res, 200, state.preferences);
      }
      if (api === "/preferences") return json(res, 200, state.preferences);
      if (req.method === "POST" && (m = api.match(/^\/pr\/(\d+)\/merge$/))) {
        const body = await readBody(req);
        state.calls.push({ type: "merge", pr: Number(m[1]), ...body });
        const detail = withEdits(detailFor(Number(m[1])));
        const plan = body.stack ? detail.merge?.stack : detail.merge?.single.possible ? detail.merge.single : null;
        if (!plan) return json(res, 400, { error: `#${detail.number} is based on ${detail.base}`, code: "NOT_ON_TRUNK" });
        if (plan.blockers.length) return json(res, 409, { error: plan.blockers.join("; "), code: "MERGE_BLOCKED" });
        const byBranch = new Map(detail.stack.map((e) => [e.branch, e]));
        const chain = [detail.number];
        for (let e = detail.stack.find((x) => x.isCurrent); e && byBranch.has(e.base); ) {
          e = byBranch.get(e.base);
          chain.unshift(e.ref.number);
        }
        const merged = body.stack ? chain : [detail.number];
        for (const n of merged) (state.edits[n] ??= {}).state = "merged";
        for (const n of merged) state.edits[n].merge = null;
        return json(res, 200, { merged, queued: false });
      }
      if (req.method === "POST" && (m = api.match(/^\/pr\/(\d+)\/auto-merge$/))) {
        const body = await readBody(req);
        state.calls.push({ type: "auto-merge", pr: Number(m[1]), ...body });
        const detail = withEdits(detailFor(Number(m[1])));
        // /__state?autoMergeRefused=true: GitHub refuses (the repository doesn't allow it).
        if (state.autoMergeRefused && body.enabled) return json(res, 422, { error: "Merge when ready is off for this repository (Settings → General → Allow auto-merge)", code: "AUTO_MERGE_NOT_ALLOWED" });
        if (body.enabled && !detail.merge?.auto.possible) return json(res, 409, { error: detail.merge?.auto.reason ?? "Auto-merge isn't possible", code: "AUTO_MERGE_UNAVAILABLE" });
        // In a GitHub stack: on for this PR and every one below it (held by this one), or off
        // for every PR the request covering this one covers. (As the server: see setAutoMerge.)
        if (body.enabled && detail.autoMerge?.heldBy) return json(res, 409, { error: `Already on: #${detail.autoMerge.heldBy} merges the stack up to it, this PR included, once all are ready`, code: "AUTO_MERGE_ON" });
        const covered = (body.enabled ? detail.merge?.auto.stack : detail.autoMerge?.stack) ?? [detail.number];
        const autoMerge = body.enabled ? { method: detail.merge.method, enabledBy: "you", enabledAt: new Date().toISOString(), ...(detail.nativeStack && { stack: covered }) } : null;
        for (const n of covered) {
          (state.edits[n] ??= {}).autoMerge = n === detail.number || !autoMerge ? autoMerge : { method: autoMerge.method, enabledBy: null, enabledAt: null, stack: covered, heldBy: detail.number };
          delete state.served[n];
        }
        return json(res, 200, { autoMerge, ...(detail.nativeStack && { prs: covered }) });
      }
      if (req.method === "POST" && (m = api.match(/^\/pr\/(\d+)\/checks\/rerun$/))) {
        const body = await readBody(req);
        state.calls.push({ type: "rerun", pr: Number(m[1]), ...body });
        const detail = withEdits(detailFor(Number(m[1])));
        const hit = (c) => (body.jobId ? c.jobId === body.jobId : c.state === "failure" && c.jobId);
        (state.edits[detail.number] ??= {}).checks = detail.checks.map((c) => (hit(c) ? { ...c, state: "pending", durationSeconds: null } : c));
        return json(res, 200, withEdits(detailFor(detail.number)));
      }
      if (api === "/branch") {
        const detail = branchDetail(url.searchParams.get("name"));
        return detail ? json(res, 200, detail) : json(res, 404, { error: "Branch not found", code: "BRANCH_NOT_FOUND" });
      }
      if (api === "/file" && state.fileDown) return json(res, 500, { error: "git show failed", code: "ERROR" });
      if (api === "/file") {
        // (/__state?headUnread113=true: #113's head isn't here: its files can't be read.)
        if (state.headUnread113 && url.searchParams.get("ref") === "head113") return json(res, 404, { error: "Not here", code: "FILE_NOT_FOUND" });
        // (/__state?fileDelayMs=N: reads at the rebased #113 take that long.)
        if (/113[bc]$/.test(url.searchParams.get("ref") ?? "")) await new Promise((r) => setTimeout(r, state.fileDelayMs ?? 0));
        const lines = fileContents[`${url.searchParams.get("ref")}:${url.searchParams.get("path")}`] ?? fileContents[url.searchParams.get("path")];
        return lines ? json(res, 200, { path: url.searchParams.get("path"), ref: url.searchParams.get("ref"), lines, ...(state.midPush113 && { blob: "b".repeat(40) }) }) : json(res, 404, { error: "Not found", code: "FILE_NOT_FOUND" });
      }
      if (req.method === "POST" && (m = api.match(/^\/pr\/(\d+)\/comments$/))) {
        const body = await readBody(req);
        state.calls.push({ type: "comment", pr: Number(m[1]), ...body });
        if (/fail/i.test(body.body)) return json(res, 422, { error: "GitHub rejected the comment", code: "GITHUB_422" });
        return json(res, 201, { ok: true });
      }
      if (req.method === "POST" && (m = api.match(/^\/pr\/(\d+)\/reviews$/))) {
        const body = await readBody(req);
        state.calls.push({ type: "review", pr: Number(m[1]), ...body });
        if (/fail/i.test(body.body ?? "")) return json(res, 422, { error: "Review cannot be submitted right now", code: "REVIEW_REJECTED" });
        state.reviewed.add(Number(m[1]));
        return json(res, 201, { ok: true });
      }
      return json(res, 404, { error: "Not found", code: "NOT_FOUND" });
    }

    let file = join(dist, normalize(path).replace(/^\/+/, ""));
    if (!existsSync(file) || !extname(file)) file = join(dist, "index.html");
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    // Like pile's server: the saved theme is written into the page, and so is
    // /__state?inboxVariant=NAME (the server's PILE_INBOX_VARIANT).
    const theme = state.preferences.theme;
    // (Its media is signed as GitHub's is: the page is told so.)
    if (file.endsWith("index.html")) {
      const attributes = `data-signed-hosts="${req.headers.host}"${theme === "light" || theme === "dark" ? ` data-theme="${theme}"` : ""}${state.inboxVariant ? ` data-inbox-variant="${state.inboxVariant}"` : ""}`;
      return res.end(readFileSync(file, "utf8").replace("<html", `<html ${attributes}`));
    }
    res.end(readFileSync(file));
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: actual } = server.address();
      resolve({ url: `http://127.0.0.1:${actual}`, state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = await startMockServer(Number(process.argv[2] ?? 4600));
  console.log(`${server.url}/#token=${TOKEN}`);
}
