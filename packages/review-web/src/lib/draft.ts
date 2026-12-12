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

/** What a body says while a file is still going up: the placeholder isn't part of the description. */
export function withoutPlaceholders(body: string): string {
  return body.replace(/!\[Uploading [^\]\n]*\]\(uploading-\d+\)\n?/g, "");
}
