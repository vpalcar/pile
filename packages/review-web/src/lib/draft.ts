import { Marked } from "marked";

/**
 * A draft description, shown the way GitHub will once the PR exists. Files in the draft
 * are linked as `./name` (that's what `gh` looks for on upload); here they point at the
 * review server, which serves them from the draft's folder.
 */

const VIDEO = /\.(mp4|mov|webm)$/i;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const marked = new Marked({
  gfm: true,
  // GitHub keeps a comment's single line breaks.
  breaks: true,
  renderer: {
    // A video is written like an image; GitHub plays it from its own line.
    image({ href, title, text }) {
      href = href.replace(/"/g, "%22");
      const label = text.replace(/"/g, "&quot;");
      const caption = title ? ` title="${title.replace(/"/g, "&quot;")}"` : "";
      return VIDEO.test(href.split(/[?#]/)[0])
        ? `<video src="${href}" controls preload="metadata" aria-label="${label}"${caption}></video>`
        : `<img src="${href}" alt="${label}"${caption}>`;
    },
  },
});

/** `./name` links to the draft's files become `urlFor(name)`; other links stay as written. */
export function localLinksToUrls(body: string, names: string[], urlFor: (name: string) => string): string {
  let out = body;
  for (const name of names) out = out.replace(new RegExp(`\\]\\(\\./${escape(name)}\\)`, "g"), () => `](${urlFor(name)})`);
  return out;
}

/** The HTML for a draft body. Not safe by itself: <Markdown> sanitizes it. */
export function renderDraft(body: string, names: string[], urlFor: (name: string) => string): string {
  return marked.parse(localLinksToUrls(body, names, urlFor), { async: false });
}

/** The reference for a file in the draft, as the body should hold it (a video on lines of its own). */
export function assetReference(asset: { name: string; kind: "image" | "video" }, label: string): string {
  const ref = `![${label.replace(/[[\]]/g, "")}](./${asset.name})`;
  return asset.kind === "video" ? `\n${ref}\n` : ref;
}

/**
 * The body without the references to a file (when the file is removed from the draft). A
 * reference on a line of its own takes the line with it; one in a sentence leaves the
 * sentence whole.
 */
export function withoutReference(body: string, name: string): string {
  const ref = `!?\\[[^\\]]*\\]\\(\\./${escape(name)}\\)`;
  // (Between two blank lines: one blank line is left, not two.)
  return body
    .replace(new RegExp(`\\n\\n[ \\t]*${ref}[ \\t]*\\n\\n`, "g"), "\n\n")
    .replace(new RegExp(`(^|\\n)[ \\t]*${ref}[ \\t]*(?:\\n|$)`, "g"), "$1")
    .replace(new RegExp(`[ \\t]?${ref}`, "g"), "");
}

/**
 * What the body shows at the cursor while file number `n` goes up. The name loses its
 * brackets and line breaks: a `]` in it would end the label early, and the placeholder
 * would no longer be recognised (and so be saved into the draft).
 */
export function placeholder(fileName: string, n: number): string {
  return `![Uploading ${fileName.replace(/[[\]\r\n]+/g, " ").trim()}…](uploading-${n})`;
}

/** What a body says while a file is still going up: the placeholder isn't part of the description. */
export function withoutPlaceholders(body: string): string {
  return body.replace(/!\[Uploading [^\]\n]*\]\(uploading-\d+\)\n?/g, "");
}

/**
 * Where a cursor at `at` in `before` belongs in `after`, a change made by the page (a file's
 * placeholder going in or being swapped for its reference): text after the change keeps the
 * cursor with it, text before it doesn't move it, and inside the change it goes to the end.
 */
export function movedCursor(before: string, after: string, at: number): number {
  const most = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < most && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < most - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  if (at >= before.length - suffix) return at + after.length - before.length;
  if (at <= prefix) return at;
  return after.length - suffix;
}

/**
 * Where the selection goes once the page has changed the body (null: leave it, because
 * nothing changed; React only moves the cursor when the text does, and a position kept
 * for later would land after the next keystroke instead).
 */
export function cursorAfter(before: string, after: string, start: number, end: number): [number, number] | null {
  if (before === after) return null;
  return [movedCursor(before, after, start), movedCursor(before, after, end)];
}
