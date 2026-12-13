import { pipeline } from "node:stream";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ItemRef, MergeRequest, NewNoteRequest, Preferences, PRUpdate, RerunRequest, ReviewRequest } from "@pile/review-web/api";
import { ReviewService } from "./service.js";
import { readPreferences, writePreferences } from "./preferences.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".map": "application/json",
};

/** What draft files are served as (the types `gh` can attach). */
const ASSET_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/** The built web app ships next to the CLI bundle in dist/review-web. */
function findWebRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "review-web"), join(here, "..", "review-web"), join(here, "..", "..", "review-web")];
  const root = candidates.find((dir) => existsSync(join(dir, "index.html")));
  if (!root) throw new Error(`Review app assets not found (looked in ${candidates.join(", ")}). Run \`pnpm build\`.`);
  return root;
}

export interface ReviewServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startReviewServer(options: {
  service: ReviewService;
  initial: ItemRef | null;
  port?: number;
  /** Tried when `port` isn't given; a random free port is used if it's taken. */
  preferredPort?: number;
  host?: string;
  /** Where preferences are kept (tests); ~/.config/pile/review.json otherwise. */
  preferences?: { read(): Preferences; write(change: unknown): Preferences };
  /** Fixed token (tests); random otherwise. */
  token?: string;
  /** Directory of the built web app (tests); found next to the bundle otherwise. */
  webRoot?: string;
  /** Which experimental inbox to show (tests); PILE_INBOX_VARIANT otherwise. */
  inboxVariant?: string;
  /** Which look to show when none is saved (tests); PILE_LOOK otherwise. */
  look?: string;
}): Promise<ReviewServer> {
  const { service, initial } = options;
  const host = options.host ?? "127.0.0.1";
  const token = options.token ?? randomBytes(24).toString("base64url");
  const webRoot = options.webRoot ?? findWebRoot();
  let port = options.port ?? 0;
  const preferences = options.preferences ?? { read: () => readPreferences(), write: (change: unknown) => writePreferences(change) };

  const allowedHost = (value: string | undefined) =>
    !!value && [`127.0.0.1:${port}`, `localhost:${port}`].includes(value);

  /**
   * The token comes in a header, except for a draft's files: <img> and <video> can't send
   * one, so those (and only those, read-only) may carry it in the query.
   */
  const authorized = (req: IncomingMessage, url: URL) => {
    const fromQuery = req.method === "GET" && url.pathname.startsWith("/api/draft/assets/");
    const given = Buffer.from(String(req.headers["x-pile-token"] ?? (fromQuery ? url.searchParams.get("token") : "") ?? ""));
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(json);
  };

  const readBody = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      let data = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        data += chunk;
        if (data.length > 2_000_000) reject(new Error("Request too large"));
      });
      req.on("end", () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          reject(new Error("Invalid JSON"));
        }
      });
    });

  /** Streams a file; a read error or a client that goes away ends both sides and closes the file. */
  const pipe = (file: string, res: ServerResponse, range?: { start: number; end: number }) => {
    pipeline(createReadStream(file, range), res, () => {
      if (!res.writableEnded) res.destroy();
    });
  };

  /** A draft's image or video, with byte ranges so a video can seek. Sandboxed: an SVG's scripts don't run. */
  const sendAsset = (req: IncomingMessage, res: ServerResponse, file: string) => {
    const size = statSync(file).size;
    const headers = {
      "content-type": ASSET_MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "accept-ranges": "bytes",
    };
    const range = String(req.headers.range ?? "").match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { ...headers, "content-range": `bytes */${size}` }).end();
        return;
      }
      res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
      pipe(file, res, { start, end });
      return;
    }
    res.writeHead(200, { ...headers, "content-length": size });
    pipe(file, res);
  };

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!authorized(req, url)) return send(res, 401, { error: "Missing or wrong token", code: "UNAUTHORIZED" });
    const path = url.pathname.slice("/api".length);
    const method = req.method ?? "GET";
    let match: RegExpMatchArray | null;

    if (method === "GET" && path === "/session") return send(res, 200, await service.session(initial));
    // An explicit refresh: everything read from GitHub is read again (the page and inbox follow).
    if (method === "POST" && path === "/refresh") {
      service.refreshAll();
      return send(res, 200, { ok: true });
    }
    if (method === "GET" && path === "/inbox") {
      return send(res, 200, await service.inbox({ fresh: url.searchParams.has("fresh") }));
    }
    if (method === "GET" && (match = path.match(/^\/pr\/(\d+)$/))) {
      const ref = { kind: "pr" as const, number: Number(match[1]) };
      if (url.searchParams.has("fresh")) service.reread(ref);
      return send(res, 200, await service.detail(ref));
    }
    if (method === "GET" && path === "/branch") {
      const name = url.searchParams.get("name");
      if (!name) return send(res, 400, { error: "Missing branch name", code: "BAD_REQUEST" });
      if (url.searchParams.has("fresh")) service.reread({ kind: "branch", name });
      return send(res, 200, await service.detail({ kind: "branch", name }));
    }
    if (method === "GET" && path === "/file") {
      const ref = url.searchParams.get("ref");
      const file = url.searchParams.get("path");
      if (!ref || !file) return send(res, 400, { error: "Missing ref or path", code: "BAD_REQUEST" });
      // (Given to git as revisions: never as options.)
      if ([ref, url.searchParams.get("mergeBaseWith") ?? ""].some((v) => v.startsWith("-"))) return send(res, 400, { error: "Bad ref", code: "BAD_REQUEST" });
      // (?maxBytes=N[&mergeBaseWith=SHA]: for highlighting; see service.file.)
      const maxBytes = Number(url.searchParams.get("maxBytes"));
      const forHighlight = Number.isFinite(maxBytes) && maxBytes > 0 ? { maxBytes, mergeBaseWith: url.searchParams.get("mergeBaseWith") ?? undefined } : undefined;
      return send(res, 200, await service.file(ref, file, forHighlight));
    }
    // An image or video for a description or comment: the raw file, its name in a header.
    if (method === "POST" && path === "/attachments") {
      const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
      if (!name) return send(res, 400, { error: "Missing file name", code: "BAD_REQUEST" });
      return send(res, 201, await service.addAttachment(name, req));
    }
    // A branch's draft PR: title and description, and the files it shows (.pile/drafts).
    if (path === "/draft" || path.startsWith("/draft/assets")) {
      const branch = url.searchParams.get("branch") ?? "";
      if (!branch) return send(res, 400, { error: "Missing branch name", code: "BAD_REQUEST" });
      if (method === "GET" && path === "/draft") return send(res, 200, await service.draft(branch));
      if (method === "PUT" && path === "/draft") return send(res, 200, await service.saveDraft(branch, (await readBody(req)) as { title?: unknown; body?: unknown; base?: unknown; id?: unknown }));
      if (method === "POST" && path === "/draft/assets") {
        const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
        if (!name) return send(res, 400, { error: "Missing file name", code: "BAD_REQUEST" });
        return send(res, 201, await service.addDraftAsset(branch, name, req));
      }
      if ((match = path.match(/^\/draft\/assets\/([^/]+)$/))) {
        const name = (() => {
          try {
            return decodeURIComponent(match[1]);
          } catch {
            return ""; // a bad escape names no file
          }
        })();
        if (method === "GET") return sendAsset(req, res, await service.draftAssetPath(branch, name));
        if (method === "DELETE") return send(res, 200, await service.removeDraftAsset(branch, name));
      }
    }
    if (method === "POST" && (match = path.match(/^\/pr\/(\d+)\/comments$/))) {
      const body = (await readBody(req)) as { body?: string; attachments?: string[] };
      await service.comment(Number(match[1]), String(body.body ?? ""), Array.isArray(body.attachments) ? body.attachments.map(String) : []);
      return send(res, 201, { ok: true });
    }
    if (method === "POST" && (match = path.match(/^\/pr\/(\d+)\/reviews$/))) {
      await service.review(Number(match[1]), (await readBody(req)) as ReviewRequest);
      return send(res, 201, { ok: true });
    }
    if (method === "GET" && path === "/notes") return send(res, 200, service.notes(url.searchParams.get("branch")));
    if (method === "POST" && path === "/notes") return send(res, 201, await service.addNote((await readBody(req)) as NewNoteRequest));
    if (method === "POST" && (match = path.match(/^\/notes\/([0-9a-f]+)\/replies$/))) {
      return send(res, 201, service.replyToNote(match[1], String(((await readBody(req)) as { body?: string }).body ?? "")));
    }
    if (method === "PATCH" && (match = path.match(/^\/notes\/([0-9a-f]+)$/))) {
      return send(res, 200, service.updateNote(match[1], (await readBody(req)) as { done?: boolean; body?: string }));
    }
    if (method === "DELETE" && (match = path.match(/^\/notes\/([0-9a-f]+)$/))) {
      service.removeNote(match[1]);
      return send(res, 200, { ok: true });
    }
    if (method === "GET" && path === "/preferences") return send(res, 200, preferences.read());
    if (method === "PATCH" && path === "/preferences") return send(res, 200, preferences.write(await readBody(req)));
    if (method === "GET" && path === "/search") return send(res, 200, await service.search(url.searchParams.get("q") ?? ""));
    if (method === "GET" && path === "/usage") return send(res, 200, service.usage());
    if (method === "GET" && path === "/options") return send(res, 200, await service.options());
    if (method === "PATCH" && (match = path.match(/^\/pr\/(\d+)$/))) {
      return send(res, 200, await service.update(Number(match[1]), (await readBody(req)) as PRUpdate));
    }
    if (method === "POST" && (match = path.match(/^\/pr\/(\d+)\/merge$/))) {
      return send(res, 200, await service.merge(Number(match[1]), (await readBody(req)) as MergeRequest));
    }
    if (method === "POST" && (match = path.match(/^\/pr\/(\d+)\/auto-merge$/))) {
      const body = (await readBody(req)) as { enabled?: unknown } | null;
      if (typeof body?.enabled !== "boolean") return send(res, 400, { error: "Missing enabled (true or false)", code: "BAD_REQUEST" });
      return send(res, 200, await service.setAutoMerge(Number(match[1]), body.enabled));
    }
    if (method === "POST" && (match = path.match(/^\/pr\/(\d+)\/checks\/rerun$/))) {
      return send(res, 200, await service.rerun(Number(match[1]), (await readBody(req)) as RerunRequest));
    }
    return send(res, 404, { error: "Not found", code: "NOT_FOUND" });
  };

  const serveStatic = (res: ServerResponse, pathname: string) => {
    const relative = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
    let file = join(webRoot, relative);
    if (!file.startsWith(webRoot + sep) || !existsSync(file) || statSync(file).isDirectory()) {
      file = join(webRoot, "index.html"); // client-side routes
    }
    const type = MIME[extname(file)] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      // Only content-hashed files (chunks) and fonts may be cached for good; everything
      // else is revalidated so a rebuilt app shows up on reload.
      "cache-control": /[/\\](chunks|fonts)[/\\]/.test(file) ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(file.endsWith("index.html")
        ? {
            "content-security-policy":
              "default-src 'self'; img-src 'self' https: data:; media-src 'self' https:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
          }
        : {}),
    });
    if (file.endsWith("index.html")) {
      // The saved theme goes straight into the page, so it never flashes the other one.
      const saved = preferences.read();
      const theme = saved.theme;
      // The saved look, or else PILE_LOOK: written in too, so the page starts in it.
      const look = (saved.look ?? options.look ?? process.env.PILE_LOOK ?? "").trim().toLowerCase();
      // So does the inbox design under trial (PILE_INBOX_VARIANT); the page checks the name.
      const variant = (options.inboxVariant ?? process.env.PILE_INBOX_VARIANT ?? "").trim();
      const attributes = [
        theme === "light" || theme === "dark" ? `data-theme="${theme}"` : "",
        /^[\w-]{1,32}$/.test(variant) ? `data-inbox-variant="${variant}"` : "",
        /^[a-z]{1,32}$/.test(look) && look !== "original" ? `data-look="${look}"` : "",
      ].filter(Boolean);
      const html = readFileSync(file, "utf8");
      res.end(attributes.length ? html.replace("<html", `<html ${attributes.join(" ")}`) : html);
      return;
    }
    res.end(readFileSync(file));
  };

  const server = createServer(async (req, res) => {
    // Refuse requests addressed to any other host name (DNS rebinding).
    if (!allowedHost(req.headers.host)) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    try {
      if (url.pathname.startsWith("/api/")) await api(req, res, url);
      else serveStatic(res, url.pathname);
    } catch (error) {
      const { status, body } = ReviewService.errorBody(error);
      if (!res.headersSent) send(res, status, body);
    }
  });

  const listen = (at: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(at, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  if (!options.port && options.preferredPort) {
    // A stable port keeps the page's origin, and with it viewed files and drafts.
    await listen(options.preferredPort).catch(() => listen(0));
  } else {
    await listen(port);
  }
  port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}/#token=${token}`,
    port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
