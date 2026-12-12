import type { Draft, DraftAsset } from "./drafts.js";

/** The parts of `pile submit` that decide what a new PR says, apart from GitHub, so they can be tested. */

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface PRContent {
  title: string;
  body: string;
  /** Where the body came from: --body, the draft, or the template (a draft with no body of its own). */
  bodyFrom: "flag" | "draft" | "template";
  /** Where the title came from: --title, the draft, or the branch's own title. */
  titleFrom: "flag" | "draft" | "default";
}

/**
 * What a new PR says. What was typed on the command line wins; then the draft; then the
 * defaults (the branch's title, the repository's template). A draft with no body of its
 * own leaves the body to the template.
 */
export function chooseContent(options: { draft: Draft | null; titleFlag?: string; bodyFlag?: string; template: string; fallbackTitle: string }): PRContent {
  const { draft, titleFlag, bodyFlag, template, fallbackTitle } = options;
  const titleFrom = titleFlag !== undefined ? "flag" : draft?.title.trim() ? "draft" : "default";
  const title = titleFlag ?? (draft?.title.trim() || fallbackTitle);
  if (bodyFlag !== undefined) return { title, titleFrom, body: bodyFlag, bodyFrom: "flag" };
  if (draft?.body.trim()) return { title, titleFrom, body: draft.body, bodyFrom: "draft" };
  return { title, titleFrom, body: template, bodyFrom: "template" };
}

const reference = (name: string) => `(./${name})`;

/** The draft's files this body shows: the only ones worth uploading. */
export function usedAssets(body: string, assets: DraftAsset[]): DraftAsset[] {
  return assets.filter((asset) => body.includes(reference(asset.name)));
}

/** The body with the images and videos taken out, for a PR made before they're uploaded. */
export function withoutAssets(body: string, assets: DraftAsset[]): string {
  let out = body;
  for (const { name } of assets) out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(\\./${escape(name)}\\)\\n?`, "g"), "");
  return out;
}

/** The files still referenced as local (`./name`) in a body that should have been rewritten to URLs. */
export function leftLocal(body: string, assets: DraftAsset[]): string[] {
  return usedAssets(body, assets).map((a) => a.name);
}

/** Alt texts of the videos in a body (`![label](./clip.mp4)`): gh rewrites them to links GitHub won't play. */
export function videoLabels(body: string, videos: string[]): string[] {
  return videos.flatMap((name) => [...body.matchAll(new RegExp(`!\\[([^\\]]*)\\]\\(\\./${escape(name)}\\)`, "g"))].map((m) => m[1]));
}

const UPLOADED = /!?\[([^\]]*)\]\(https:\/\/github\.com\/user-attachments\/assets\/[^)\s]+\)/g;

/**
 * Whether `prBody` is gh's rewrite of `draftBody`: the same text, with each of the draft's
 * files (`./name`) swapped for an uploaded asset, as an image or (a video) a link. Tells
 * an upload that went through, from a description someone changed on GitHub.
 */
export function isUploadOf(prBody: string, draftBody: string, assets: DraftAsset[]): boolean {
  const used = usedAssets(draftBody, assets);
  if (used.length === 0) return false;
  let local = draftBody;
  for (const { name } of used) local = local.replace(new RegExp(`!?\\[([^\\]]*)\\]\\(\\./${escape(name)}\\)`, "g"), "[$1](@)");
  return prBody.replace(UPLOADED, "[$1](@)") === local.replace(UPLOADED, "[$1](@)");
}
