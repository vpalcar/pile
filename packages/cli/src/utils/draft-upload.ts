import { ghWithAttachments, videosAsPlayers } from "../review/attachments.js";
import { leftLocal, usedAssets, videoLabels } from "./draft-submit.js";
import type { Draft, DraftStore } from "./drafts.js";

export interface DraftUploadDeps {
  /** Runs `gh <command> --body-file … --attach …` (replaceable in tests). */
  upload?: typeof ghWithAttachments;
  prs: {
    get(number: number): Promise<{ body: string | null }>;
    update(change: { number: number; body: string }): Promise<unknown>;
  };
}

/**
 * Puts a draft's images and videos on a PR that already exists. GitHub has no upload API,
 * so `gh pr edit --attach` does it and swaps each `./name` in the body for the uploaded
 * URL. Videos then need a fix (see videosAsPlayers). Throws, saying what went wrong,
 * when a file was left as a local link.
 */
export async function uploadDraftAssets(options: { drafts: DraftStore; branch: string; draft: Draft; number: number; repo: string } & DraftUploadDeps): Promise<{ uploaded: number }> {
  const { drafts, branch, draft, number, repo, prs } = options;
  const used = usedAssets(draft.body, draft.assets);
  if (used.length === 0) return { uploaded: 0 };
  const files = used.map((a) => ({ name: a.name, kind: a.kind, path: drafts.assetPath(branch, a.name) }));
  await (options.upload ?? ghWithAttachments)({ repo, command: ["pr", "edit", String(number)], body: draft.body, files });

  const labels = videoLabels(draft.body, files.filter((f) => f.kind === "video").map((f) => f.name));
  const now = (await prs.get(number)).body ?? "";
  const fixed = labels.length > 0 ? videosAsPlayers(now, labels) : now;
  if (fixed !== now) await prs.update({ number, body: fixed });
  const stuck = leftLocal(fixed, used);
  if (stuck.length > 0) throw new Error(`GitHub kept local links for ${stuck.join(", ")}`);
  return { uploaded: files.length };
}
