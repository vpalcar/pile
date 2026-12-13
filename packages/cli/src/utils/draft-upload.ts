import { ghWithAttachments, videosAsPlayers } from "../review/attachments.js";
import { chooseContent, isUploadOf, leftLocal, usedAssets, videoLabels, type PRContent } from "./draft-submit.js";
import type { Draft, DraftStore } from "./drafts.js";

export interface DraftUploadDeps {
  /** Runs `gh <command> --body-file … --attach …` (replaceable in tests). */
  upload?: typeof ghWithAttachments;
  prs: {
    get(number: number): Promise<{ body: string | null }>;
    update(change: { number: number; body?: string; title?: string }): Promise<unknown>;
  };
}

/**
 * Puts a draft's images and videos on a PR that already exists. GitHub has no upload API,
 * so `gh pr edit --attach` does it and swaps each `./name` in the body for the uploaded
 * URL. Videos then need a fix (see videosAsPlayers). Throws, saying what went wrong,
 * when a file was left as a local link.
 */
export async function uploadDraftAssets(
  options: {
    drafts: DraftStore;
    branch: string;
    draft: Draft;
    number: number;
    repo: string;
    previous?: string;
    wait?: (ms: number) => Promise<void>;
    /** gh did its part on an earlier run (see Submitted.uploaded): only the read back is left. */
    alreadyUploaded?: boolean;
    /** Called once gh has put the files up, before the description is read back. */
    onUploaded?: () => void;
  } & DraftUploadDeps,
): Promise<{ uploaded: number }> {
  const { drafts, branch, draft, number, repo, prs } = options;
  const used = usedAssets(draft.body, draft.assets);
  if (used.length === 0) return { uploaded: 0 };
  const files = used.map((a) => ({ name: a.name, kind: a.kind, path: drafts.assetPath(branch, a.name) }));
  if (!options.alreadyUploaded) {
    await (options.upload ?? ghWithAttachments)({ repo, command: ["pr", "edit", String(number)], body: draft.body, files });
    options.onUploaded?.();
  }

  const labels = videoLabels(draft.body, files.filter((f) => f.kind === "video").map((f) => f.name));
  // A read right after the edit can still give the description from before it (`previous`):
  // fixing that one would put it back. Read again until the edit shows.
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let now = (await prs.get(number)).body ?? "";
  for (let tries = 1; options.previous !== undefined && now === options.previous && tries < 6; tries++) {
    await wait(1000 * tries);
    now = (await prs.get(number)).body ?? "";
  }
  if (options.previous !== undefined && now === options.previous) throw new Error("GitHub doesn't show the uploaded files in the description yet");
  const fixed = labels.length > 0 ? videosAsPlayers(now, labels) : now;
  if (fixed !== now) await prs.update({ number, body: fixed });
  const stuck = leftLocal(fixed, used);
  if (stuck.length > 0) throw new Error(`GitHub kept local links for ${stuck.join(", ")}`);
  return { uploaded: files.length };
}

/** What became of a branch's draft once its PR exists: spent, or kept (and why). */
export interface DraftOutcome {
  used: boolean;
  kept?: string;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * Finishes a PR opened from a draft: brings it up to the draft (its files uploaded, and
 * its text, if the draft changed since the PR was opened from a queue), then deletes the
 * draft. The draft is kept, with the reason, whenever the PR doesn't hold all of it: a
 * flag replaced part of it, a file isn't in the description, an upload failed, or it was
 * edited meanwhile. Nothing the user wrote or added is deleted before it is on the PR.
 *
 * `seen` is the draft as it was read when the PR's content was chosen; `posted` is what the
 * PR says now (pile just opened it, or a queued create just ran).
 */
async function finishDraftUnguarded(
  options: {
    drafts: DraftStore;
    branch: string;
    seen: Draft;
    content: PRContent & { titleFrom: "flag" | "draft" | "default" };
    posted: { title: string; body: string };
    number: number;
    repo: string;
    /** Finishing an earlier submit's PR: what that one got done, and whether the title was changed on GitHub since. */
    resume?: { uploaded: boolean; titleChanged: boolean; openedWith: string; openedTitle?: string; titleByFlag?: boolean };
  } & DraftUploadDeps,
): Promise<DraftOutcome> {
  const { drafts, branch, seen, content, posted, number, resume } = options;
  const where = `the draft is kept in ${drafts.folder(branch)}`;
  const reasons: string[] = [];
  if (content.bodyFrom === "flag") reasons.push("--body was given, so its description wasn't used");
  // (Finishing an earlier PR, --title isn't applied: the title is the one it was opened with.)
  // (On a resume, only for a PR opened with --title: one given now isn't applied there.)
  if (content.titleFrom === "flag" && (!resume || resume.titleByFlag) && seen.title.trim() && seen.title.trim() !== content.title) reasons.push("--title was given, so its title wasn't used");

  if (content.bodyFrom === "template" && seen.assets.length > 0) {
    reasons.push(`its description was empty, so its ${seen.assets.length} ${plural(seen.assets.length, "file wasn't", "files weren't")} added`);
  }
  let titleFailed = false;
  // A queued PR was opened with the title of its day: the draft's may be newer, whatever
  // its description (not over a title someone changed on GitHub since).
  if (content.titleFrom === "draft" && content.title !== posted.title) {
    // (Renamed on GitHub: unspent only if the draft's title changed since the PR was opened with it.)
    if (resume?.titleChanged) {
      if (content.title !== resume.openedTitle) reasons.push("the PR's title was changed on GitHub, so the draft's new title wasn't used");
    } else {
      try {
        await options.prs.update({ number, title: content.title });
        // (Pile's own change: a later resume doesn't take it for one made on GitHub.)
        const mark = drafts.submitted(branch);
        if (mark?.pr === number) drafts.markSubmitted(branch, { ...mark, title: content.title });
      } catch (error) {
        // (The rest is still tried; this keeps the draft, and its note, for a later submit.)
        titleFailed = true;
        reasons.push(`its title couldn't be set (${error instanceof Error ? error.message : String(error)}), so the PR has the earlier one`);
      }
    }
  }
  if (content.bodyFrom === "draft") {
    const used = usedAssets(content.body, seen.assets);
    try {
      if (used.length > 0) {
        const before = drafts.submitted(branch);
        if (before?.pr === number && !resume?.uploaded) drafts.markSubmitted(branch, { ...before, sending: content.body });
        await uploadDraftAssets({
          ...options,
          draft: { ...seen, body: content.body },
          // (A read still giving the description the PR was opened with is stale: read again.)
          previous: resume?.uploaded ? resume.openedWith : posted.body,
          alreadyUploaded: resume?.uploaded,
          onUploaded: () => {
            // (The files are up either way: a note the disk won't take doesn't make them not so.)
            try {
              const mark = drafts.submitted(branch);
              if (mark?.pr === number) drafts.markSubmitted(branch, { ...mark, uploaded: true, sent: content.body });
            } catch {
              // (A later submit tells gh's rewrite by its look: isUploadOf.)
            }
          },
        });
      } else if (content.body !== posted.body) {
        await options.prs.update({ number, body: content.body });
        // (Pile's own change: a later resume doesn't take it for an edit on GitHub.)
        const mark = drafts.submitted(branch);
        if (mark?.pr === number) drafts.markSubmitted(branch, { ...mark, body: content.body });
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const missing = used.length > 0 ? `without ${plural(used.length, "its file", `its ${used.length} files`)}` : "with the draft's earlier text";
      const also = reasons.length > 0 ? ` Also: ${reasons.join("; ")}.` : "";
      return { used: true, kept: `${why}. The PR is open ${missing}; ${where}, and \`pile submit\` tries again.${also}` };
    }
    // (On the PR now: a later submit has nothing to pick up, unless the title is still to set.)
    if (!titleFailed) drafts.unmarkSubmitted(branch);
    const unused = seen.assets.filter((a) => !used.includes(a));
    if (unused.length > 0) {
      reasons.push(`${unused.map((a) => a.name).join(", ")} ${plural(unused.length, "isn't", "aren't")} in its description, so ${plural(unused.length, "it wasn't", "they weren't")} added`);
    }
  }
  // (The description isn't the draft's: a later submit has nothing of it to put on the PR.)
  if (content.bodyFrom !== "draft" && !titleFailed) drafts.unmarkSubmitted(branch);
  // (Used: its title, or its description, went into the PR.)
  if (reasons.length > 0) return { used: content.titleFrom === "draft" || content.bodyFrom === "draft", kept: `${reasons.join("; ")}; ${where}` };
  if (!drafts.removeIfUnchanged(branch, seen)) return { used: true, kept: `it was changed while the PR was being opened, so the PR has the earlier version; ${where}` };
  return { used: true };
}

/**
 * After `pile sync` has opened a PR queued offline by `pile submit`: finishes it from the
 * branch's draft as it is now (the queue holds the text of its day, without the files).
 * null when the queued PR wasn't made from a draft, or the draft is gone.
 */
/** What a queued create from a draft finishes with now: its flags as queued, the draft as it is. */
export function queuedContent(drafts: DraftStore, payload: Record<string, unknown>): { content: ReturnType<typeof chooseContent>; files: number } | null {
  const from = payload.fromDraft as { titleFrom?: unknown; bodyFrom?: unknown } | undefined;
  const branch = payload.branch;
  if (!from || typeof branch !== "string" || !drafts.exists(branch)) return null;
  const seen = drafts.get(branch);
  const content = chooseContent({
    draft: seen,
    titleFlag: from.titleFrom === "flag" ? String(payload.title ?? "") : undefined,
    bodyFlag: from.bodyFrom === "flag" ? String(payload.body ?? "") : undefined,
    template: from.bodyFrom === "template" ? String(payload.body ?? "") : "",
    fallbackTitle: String(payload.title ?? ""),
  });
  return { content, files: content.bodyFrom === "draft" ? usedAssets(content.body, seen.assets).length : 0 };
}

async function finishQueuedDraftUnguarded(
  options: {
    drafts: DraftStore;
    payload: Record<string, unknown>;
    /** `existed`: the replay found a PR already open for the branch rather than opening one. */
    pr: { number: number; title: string; body: string | null; existed?: boolean };
    repo: string;
  } & DraftUploadDeps,
): Promise<{ branch: string; outcome: DraftOutcome } | null> {
  const { drafts, payload, pr } = options;
  const from = payload.fromDraft as { titleFrom?: unknown; bodyFrom?: unknown } | undefined;
  const branch = payload.branch;
  if (!from || typeof branch !== "string" || !drafts.exists(branch)) return null;
  const queued = { title: String(payload.title ?? ""), body: String(payload.body ?? "") };
  const seen = drafts.get(branch);
  const content = chooseContent({
    draft: seen,
    titleFlag: from.titleFrom === "flag" ? queued.title : undefined,
    bodyFlag: from.bodyFrom === "flag" ? queued.body : undefined,
    template: from.bodyFrom === "template" ? queued.body : "",
    fallbackTitle: queued.title,
  });
  if (pr.existed) {
    // Pile's own, half finished by an earlier replay that was cut off: picked up from its note.
    if (drafts.submitted(branch)?.pr === pr.number) {
      const resumed = await resumeDraftUnguarded({ ...options, branch, seen, content, pr });
      if (resumed) return { branch, outcome: resumed };
    }
    // One that says what the queue does is pile's own too (an earlier try opened it); any
    // other keeps its own description, as with \`pile submit\`.
    if (pr.title !== queued.title || (pr.body ?? "") !== queued.body) {
      return { branch, outcome: { used: false, kept: `#${pr.number} was already open for ${branch}, so the draft wasn't used; it is kept in ${drafts.folder(branch)}` } };
    }
  }
  const posted = { title: pr.title, body: pr.body ?? "" };
  // (Noted whatever it takes from the draft, so a replay cut off from here knows the PR for pile's.)
  drafts.markSubmitted(branch, { pr: pr.number, body: posted.body, title: posted.title, ...(from.titleFrom === "flag" ? { titleByFlag: true } : {}), ...(from.bodyFrom === "flag" ? { bodyByFlag: true } : {}) });
  return { branch, outcome: await finishDraftUnguarded({ ...options, branch, seen, content, posted, number: pr.number }) };
}

/**
 * A later `pile submit` on a branch whose PR was opened from its draft but didn't get all of
 * it (an upload cut off, gh failing): finishes it, if the PR still says what pile opened it
 * with. null when there is nothing to finish for this PR.
 */
async function resumeDraftUnguarded(
  options: {
    drafts: DraftStore;
    branch: string;
    seen: Draft;
    content: PRContent & { titleFrom: "flag" | "draft" | "default" };
    pr: { number: number; title: string; body: string | null };
    repo: string;
  } & DraftUploadDeps,
): Promise<DraftOutcome | null> {
  const { drafts, branch, pr } = options;
  const mark = drafts.submitted(branch);
  if (!mark || mark.pr !== pr.number) return null;
  // (Opened with --body: the description is the user's, not the draft's to put on it.)
  if (mark.bodyByFlag) {
    drafts.unmarkSubmitted(branch);
    return null;
  }
  // (Edited on GitHub since: rewriting it with the draft would undo that. Once gh has
  // uploaded the files, the description is its rewrite: only the read back is left.)
  // (gh's rewrite of the draft is an upload that went through, though pile was cut off
  // before it could note so.)
  // (Against what gh was handed, if noted: the draft may have been edited since.)
  const handed = mark.sending ?? options.seen.body;
  const viaGh = !mark.uploaded && (pr.body ?? "") !== mark.body && isUploadOf(pr.body ?? "", handed, options.seen.assets);
  const uploaded = !!mark.uploaded || viaGh;
  const sent = mark.uploaded ? mark.sent : viaGh ? handed : undefined;
  if (!uploaded && (pr.body ?? "") !== mark.body) {
    drafts.unmarkSubmitted(branch); // (said once: nothing a later submit can do about it)
    return { used: false, kept: `#${pr.number}'s description was changed after pile opened it, so the rest of the draft wasn't added; add it on GitHub. The draft is kept in ${drafts.folder(branch)}` };
  }
  // (The files went up with the description of that day: one edited since isn't on the PR.)
  if (uploaded && options.seen.body !== sent) {
    drafts.unmarkSubmitted(branch); // (said once: nothing a later submit can do about it)
    return { used: false, kept: `the draft's description was changed after its files went up to #${pr.number}, so the changes aren't on the PR; add them on GitHub. The draft is kept in ${drafts.folder(branch)}` };
  }
  // (--title isn't applied to a PR being finished: the draft's own title counts, unless the
  // PR was opened with a --title, which is left as it is.)
  const own = mark.titleByFlag
    ? { title: pr.title, titleFrom: "flag" as const }
    : options.content.titleFrom === "flag"
      ? chooseContent({ draft: options.seen, template: "", fallbackTitle: pr.title })
      : null;
  const content = own ? { ...options.content, title: own.title, titleFrom: own.titleFrom } : options.content;
  // (Nothing left to take from the draft's description: finishDraft drops the note, unless a
  // title is still to set.)
  const resume = { uploaded, titleChanged: mark.title !== undefined && pr.title !== mark.title, openedWith: mark.body, openedTitle: mark.title, titleByFlag: mark.titleByFlag };
  return finishDraftUnguarded({ ...options, content, posted: { title: pr.title, body: pr.body ?? "" }, number: pr.number, resume });
}

/**
 * The draft's own steps (its note, its folder) can fail on the disk after the PR exists: that
 * keeps the draft and says why, rather than failing the submit and losing what it did for
 * other branches.
 */
function guarded<A extends { drafts: DraftStore }, R>(run: (options: A) => Promise<R>, kept: (options: A, why: string) => R) {
  return async (options: A): Promise<R> => {
    try {
      return await run(options);
    } catch (error) {
      return kept(options, error instanceof Error ? error.message : String(error));
    }
  };
}
const keptBecause = (drafts: DraftStore, branch: string, why: string): DraftOutcome => ({ used: false, kept: `${why}; the draft is kept in ${drafts.folder(branch)}` });

export const finishDraft = guarded(finishDraftUnguarded, (o, why) => keptBecause(o.drafts, o.branch, why));
export const resumeDraft = guarded(resumeDraftUnguarded, (o, why) => keptBecause(o.drafts, o.branch, why));
export const finishQueuedDraft = guarded(finishQueuedDraftUnguarded, (o, why) => {
  const branch = typeof o.payload.branch === "string" ? o.payload.branch : "";
  return branch ? { branch, outcome: keptBecause(o.drafts, branch, why) } : null;
});
