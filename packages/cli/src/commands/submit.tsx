import React, { useState, useEffect } from "react";
import { Box, Text } from "ink";
import { createPile } from "@pile/core";
import { createGitHub, syncStack, type GitHubInstance, type StackSyncResult } from "@pile/github";
import { stackChain, type KnownPR } from "../utils/stack-chain.js";
import { readPRTemplate } from "../utils/pr-template.js";
import { DraftStore } from "../utils/drafts.js";
import { chooseContent, usedAssets, withoutAssets, type PRContent } from "../utils/draft-submit.js";
import { finishDraft, finishQueuedDraft, queuedContent, resumeDraft, type DraftOutcome } from "../utils/draft-upload.js";
import { ghAttachProblem } from "../review/attachments.js";
import { Spinner } from "../components/Spinner.js";
import { Link } from "../components/Link.js";
import {
  SuccessMessage,
  ErrorMessage,
  WarningMessage,
  InfoMessage,
} from "../components/Message.js";
import {
  OutputOptions,
  formatJson,
  createResult,
  exitWithError,
  toCommandError,
} from "../utils/output.js";
import { openUrl } from "../utils/browser.js";
import { getPileWisdom } from "../utils/fun.js";
import { useFailureExitCode } from "../utils/exit-code.js";

export interface SubmitCommandProps {
  stack?: boolean;
  draft?: boolean;
  title?: string;
  /** Body for the current branch's PR (created or updated). */
  body?: string;
  reviewers?: string[];
  open?: boolean;
  options: OutputOptions;
}

interface PRResult {
  branch: string;
  prNumber: number;
  prUrl: string;
  created: boolean;
  /** What happened to the branch's draft, when it had one: spent, or kept (and why). */
  draft?: DraftOutcome;
  /** Something asked for that didn't happen on this PR (and what became of it). */
  warning?: string;
}

interface StackPR {
  branch: string;
  prNumber: number;
  prUrl: string;
  isNew: boolean;
  isCurrent: boolean;
}

interface QueuedResult {
  branch: string;
  operation: string;
  /** Something to know about the queued PR (its draft's files won't be in it, say). */
  note?: string;
}

type State =
  | "checking"
  | "pushing"
  | "creating_pr"
  | "updating_pr"
  | "submitting_stack"
  | "success"
  | "queued"
  | "no_github"
  | "not_initialized"
  | "on_trunk"
  | "error";

function isNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const message = err.message.toLowerCase();
  return (
    message.includes("network") ||
    message.includes("enotfound") ||
    message.includes("econnrefused") ||
    message.includes("timeout") ||
    message.includes("socket") ||
    message.includes("unable to resolve")
  );
}

/** What to tell about a draft whose PR is only queued (offline): it stays until `pile sync` has opened the PR and finished it. */
function queueNote(drafts: DraftStore, branch: string, content: PRContent, files: number): string {
  const where = `the draft is kept in ${drafts.folder(branch)}`;
  if (content.bodyFrom === "flag") return `${where}: the queued PR doesn't use all of it`;
  if (content.bodyFrom === "template" && files > 0) return `${where}: its description is empty, so its files won't be added to the queued PR`;
  return `${where} until \`pile sync\` opens the PR and adds the rest of it (its files, and anything changed since)`;
}

export function SubmitCommand({
  stack,
  draft,
  title,
  body,
  reviewers,
  open,
  options,
}: SubmitCommandProps): React.ReactElement {
  const [state, setState] = useState<State>("checking");
  useFailureExitCode(state, ["no_github", "not_initialized", "on_trunk", "error"]);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<PRResult[]>([]);
  const [queuedResults, setQueuedResults] = useState<QueuedResult[]>([]);
  const [stackPRs, setStackPRs] = useState<StackPR[]>([]);
  const [trunk, setTrunk] = useState<string>("main");
  const [stackSync, setStackSync] = useState<StackSyncResult | null>(null);

  useEffect(() => {
    async function submit() {
      try {
        const pile = await createPile();

        if (!pile.state.isInitialized()) {
          if (!options.interactive) {
            exitWithError(options, {
              code: "NOT_INITIALIZED",
              message: "Pile not initialized",
              hint: "Run `pile init` first.",
            });
          }
          setState("not_initialized");
          return;
        }

        const config = pile.state.getConfig();
        const trunk = config?.trunk ?? "main";
        const shouldOpenPR = open || config?.autoOpenPR;
        const current = await pile.git.getCurrentBranch();

        if (current === trunk) {
          if (!options.interactive) {
            exitWithError(options, {
              code: "ON_TRUNK",
              message: "Cannot submit from trunk branch",
              hint: "Check out a stacked branch first (`pile checkout <branch>`).",
            });
          }
          setState("on_trunk");
          return;
        }

        // Check if there's a remote configured
        const remote = await pile.git.getRemote();

        if (!remote) {
          if (!options.interactive) {
            exitWithError(options, {
              code: "NO_REMOTE",
              message: `No git remote "${pile.git.remoteName}" configured.`,
              hint: "Run `pile init` to set up GitHub.",
            });
          }
          setError("No git remote configured. Run `pile init` to set up GitHub.");
          setState("error");
          return;
        }

        const github = await createGitHub(pile);

        if (!github) {
          if (!options.interactive) {
            exitWithError(options, {
              code: "NO_GITHUB",
              message: "GitHub not configured",
              hint: "Set GITHUB_TOKEN or run `gh auth login`, and make sure the remote points at github.com.",
            });
          }
          setState("no_github");
          return;
        }

        // Determine branches to submit
        const branchesToSubmit: string[] = [];
        if (stack) {
          setState("submitting_stack");
          branchesToSubmit.push(...pile.stack.getAncestry(current));
        } else {
          branchesToSubmit.push(current);
        }

        const prResults: PRResult[] = [];
        const queued: QueuedResult[] = [];

        // Push all branches in a single git command. Trunk is only pushed when the
        // remote doesn't have it yet (PR bases must exist), and never with force.
        setState("pushing");
        try {
          const refs = await pile.git.getRefs();
          if (!refs.remote.has(`${pile.git.remoteName}/${trunk}`)) {
            await pile.git.push(trunk);
          }
          await pile.git.pushMultiple(branchesToSubmit, true);
        } catch (pushErr) {
          if (isNetworkError(pushErr)) {
            for (const branch of branchesToSubmit) {
              pile.state.queueOperation({
                type: "push",
                payload: { branch, force: true },
              });
              queued.push({ branch, operation: "create_pr" });
            }
            setResults(prResults);
            setQueuedResults(queued);
            setTrunk(trunk);
            if (options.json) {
              console.log(
                formatJson(createResult(true, { prs: prResults, queued }))
              );
              process.exit(0);
            }
            if (queued.length > 0 && prResults.length === 0) {
              setState("queued");
            } else {
              setState("success");
            }
            return;
          }
          throw Object.assign(
            new Error(
              `Push failed: ${pushErr instanceof Error ? pushErr.message : String(pushErr)}`
            ),
            {
              code: "PUSH_FAILED",
              hint: "The remote may have commits you don't have. Run `pile sync`, then submit again.",
            }
          );
        }

        // Branches whose PR lookup GitHub didn't answer (offline for a moment).
        const unknown = new Set<string>();
        const knownPR = new Map<string, number>();
        // Look up existing PRs for all branches in parallel
        setState("creating_pr");
        const existingPRs = await Promise.all(
          branchesToSubmit.map(async (branch) => {
            const storedRel = pile.state.getBranchRelationship(branch);
            if (storedRel?.prNumber) {
              try {
                const stored = await github.prs.get(storedRel.prNumber);
                if (stored && stored.state === "open") {
                  return { branch, pr: stored };
                }
              } catch {
                // Fall through to branch lookup
              }
            }
            try {
              return { branch, pr: await github.prs.findByBranch(branch) };
            } catch (lookupErr) {
              // Offline (GitHub unreachable, the push went through): the create below fails the
              // same way and is queued; \`pile sync\` opens the PR, or finds the one already there.
              if (isNetworkError(lookupErr)) {
                unknown.add(branch);
                // (Its PR is known from before: the change to it is queued, not a second create.)
                if (storedRel?.prNumber) knownPR.set(branch, storedRel.prNumber);
                return { branch, pr: null };
              }
              throw lookupErr;
            }
          })
        );

        // Resolve each branch's base first (cheap, local), then create or update all PRs
        // in parallel: every head and base branch is already on the remote.
        const plans = existingPRs.map(({ branch, pr: existingPR }) => {
          let parent = pile.state.getParent(branch);

          // If the parent's PR was merged, retarget onto trunk
          if (parent && parent !== trunk) {
            const parentResult = existingPRs.find((r) => r.branch === parent);
            if (parentResult?.pr?.merged) {
              parent = trunk;
              const rel = pile.state.getBranchRelationship(branch);
              if (rel) {
                pile.state.setBranchRelationship(branch, { ...rel, parent: trunk });
              }
            }
          }
          return { branch, existingPR, baseBranch: parent ?? trunk };
        });

        // A new PR says what the draft says (see chooseContent); one with a draft whose
        // images aren't up yet is made without them, then edited once gh has uploaded them.
        const template = readPRTemplate(await pile.git.getRepoRoot()) ?? "";
        const drafts = new DraftStore(await pile.git.getRepoRoot());
        const contentFor = (branch: string) => {
          const draft = drafts.exists(branch) ? drafts.get(branch) : null;
          // (--title and --body are the current branch's: the others keep their drafts.)
          const content = chooseContent({
            draft,
            titleFlag: branch === current ? title : undefined,
            bodyFlag: branch === current ? body : undefined,
            template,
            fallbackTitle: pile.state.getTitle(branch) ?? branch,
          });
          const assets = content.bodyFrom === "draft" && draft ? usedAssets(draft.body, draft.assets) : [];
          return { content, draft, createBody: withoutAssets(content.body, assets), files: assets.length };
        };
        const repo = `${github.client.repoOwner}/${github.client.repoName}`;

        // A PR opened earlier from a draft whose files didn't all go up: this submit finishes it.
        const resuming = (branch: string, existingPR: { number: number; merged?: boolean } | null) =>
          !!existingPR && !existingPR.merged && drafts.submitted(branch)?.pr === existingPR.number && drafts.exists(branch);

        // An open PR's draft: finished if pile opened the PR from it and didn't get to finish
        // (noted in the draft, or still queued for \`pile sync\`); otherwise left alone.
        // Whether an open PR is pile's own, decided before finishing it (which changes what it
        // says): it said what a queued create does, or the draft noted it.
        const ownPR = new Map<string, boolean>();
        const noteOwner = (branch: string, pr: { number: number; title: string; body: string | null }) => {
          if (ownPR.has(branch)) return;
          ownPR.set(
            branch,
            drafts.submitted(branch)?.pr === pr.number ||
              pile.state.getPendingOps().operations.some((op) => {
                const q = op.payload as { branch?: string; title?: string; body?: string };
                return op.type === "create_pr" && q.branch === branch && q.title === pr.title && (q.body ?? "") === (pr.body ?? "");
              }),
          );
        };
        const finishOpen = async (branch: string, pr: { number: number; title: string; body: string | null; merged?: boolean }, content: ReturnType<typeof contentFor>) => {
          noteOwner(branch, pr);
          const saved = content.draft;
          if (!saved) return null;
          if (resuming(branch, pr)) return resumeDraft({ drafts, branch, seen: saved, content: content.content, pr, repo, prs: github.prs });
          const queued = pile.state
            .getPendingOps()
            .operations.find((op) => op.type === "create_pr" && (op.payload as { branch?: string; fromDraft?: unknown }).branch === branch && (op.payload as { fromDraft?: unknown }).fromDraft);
          if (!queued) return null;
          return (await finishQueuedDraft({ drafts, payload: queued.payload as Record<string, unknown>, pr: { ...pr, existed: true }, repo, prs: github.prs }))?.outcome ?? null;
        };

        // Files go up with gh: without it, stop before opening a PR that would lack them.
        // (Not for a resume whose files are up already. A create after a lookup GitHub didn't
        // answer is checked too: GitHub may be back for it.)
        // (A queued create finishes with its flags as queued and the draft as it is now.)
        const queuedFiles = (branch: string) =>
          pile.state
            .getPendingOps()
            .operations.filter((op) => op.type === "create_pr" && (op.payload as { branch?: string }).branch === branch)
            .reduce((n, op) => Math.max(n, queuedContent(drafts, op.payload as Record<string, unknown>)?.files ?? 0), 0);
        const needGh = plans.filter(({ branch, existingPR }) =>
          existingPR
            ? // (Not for a merged PR, nor with --body for it: nothing of the draft goes up there.)
              !existingPR.merged &&
              !(branch === current && body !== undefined) &&
              ((resuming(branch, existingPR) && !drafts.submitted(branch)?.uploaded && contentFor(branch).files > 0) || queuedFiles(branch) > 0)
            : contentFor(branch).files > 0,
        );
        if (needGh.length > 0) {
          const problem = await ghAttachProblem();
          if (problem) {
            const names = needGh.map((p) => p.branch).join(", ");
            throw Object.assign(new Error(`${problem.message}: the draft for ${names} shows images or videos. Nothing was opened or finished, and the draft is kept`), {
              code: problem.code,
              hint: `${problem.hint ?? ""} Then run \`pile submit\` again.`.trim(),
            });
          }
        }

        const outcomes = await Promise.all(
          plans.map(async ({ branch, existingPR, baseBranch }): Promise<PRResult | QueuedResult | null> => {
            const { content, createBody, draft: saved } = contentFor(branch);
            const { title: prTitle, bodyFrom } = content;
            try {
              if (existingPR && !existingPR.merged) {
                // An open PR keeps its body, unless --body was given for it.
                const newBody = branch === current ? body : undefined;
                // (Whose it is, judged from what it says before --body replaces that.)
                noteOwner(branch, existingPR);
                if (existingPR.base.ref !== baseBranch || newBody !== undefined) {
                  await github.prs.update({
                    number: existingPR.number,
                    ...(existingPR.base.ref !== baseBranch ? { base: baseBranch } : {}),
                    ...(newBody !== undefined ? { body: newBody } : {}),
                  });
                }
                github.cache.cachePR(existingPR);
                // (Not with --body: that replaced the description pile would finish.)
                const spent = newBody === undefined ? await finishOpen(branch, existingPR, contentFor(branch)) : null;
                return {
                  branch,
                  prNumber: existingPR.number,
                  prUrl: existingPR.html_url,
                  created: false,
                  ...(spent ? { draft: spent } : {}),
                };
              }
              if (existingPR?.merged) {
                // Branch already merged, clean it up and skip
                return null;
              }

              const pr = await github.prs.create({
                title: prTitle,
                body: createBody,
                head: branch,
                base: baseBranch,
                draft: draft ?? false,
              });
              // (Noted first, so a submit cut off from here on picks up where this one stopped.)
              // (A disk that won't take the note doesn't undo the PR: finishing goes on without it.)
              let warning: string | undefined;
              try {
                if (saved && bodyFrom === "draft") drafts.markSubmitted(branch, { pr: pr.number, body: createBody, title: prTitle, ...(content.titleFrom === "flag" ? { titleByFlag: true } : {}) });
              } catch (error) {
                warning = `Couldn't note #${pr.number} in the draft (${error instanceof Error ? error.message : String(error)}): if its files don't go up now, add them on GitHub`;
              }
              // (The PR exists: a reviewer request that fails is said, not taken for a failed create.)
              if (reviewers && reviewers.length > 0) {
                await github.prs.requestReviewers(pr.number, reviewers).catch((error: unknown) => {
                  warning = `${warning ? `${warning}; ` : ""}Couldn't request ${reviewers.join(", ")} on #${pr.number}: ${error instanceof Error ? error.message : String(error)}`;
                });
              }
              github.cache.cachePR(pr);
              if (shouldOpenPR) {
                openUrl(pr.html_url);
              }
              // The PR exists now: the draft has done its job, unless part of it isn't on the PR.
              const spent = saved ? await finishDraft({ drafts, branch, seen: saved, content, posted: { title: prTitle, body: createBody }, number: pr.number, repo, prs: github.prs }) : undefined;
              return { branch, prNumber: pr.number, prUrl: pr.html_url, created: true, ...(spent ? { draft: spent } : {}), ...(warning ? { warning } : {}) };
            } catch (prErr) {
              // Back online by the create, for a branch whose PR the lookup missed: that PR is the one.
              if (unknown.has(branch) && /already exists/i.test(prErr instanceof Error ? prErr.message : "")) {
                const found = await github.prs.findByBranch(branch).catch(() => null);
                if (found) {
                  // (Best effort, as for a PR found up front: a failure here doesn't sink the other branches.)
                  const said: string[] = [];
                  const say = (what: string) => (error: unknown) => void said.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
                  if (found.base.ref !== baseBranch) await github.prs.update({ number: found.number, base: baseBranch }).catch(say(`#${found.number} wasn't moved onto ${baseBranch}`));
                  if (reviewers && reviewers.length > 0) await github.prs.requestReviewers(found.number, reviewers).catch(say(`Couldn't request ${reviewers.join(", ")} on #${found.number}`));
                  // (--body is for the PR however it was found, as on the existing-PR path; it
                  // replaces the description a draft would finish.)
                  const newBody = branch === current ? body : undefined;
                  noteOwner(branch, found);
                  let warning: string | undefined;
                  if (newBody !== undefined) {
                    // (Best effort too; offline, queued like any update.)
                    await github.prs.update({ number: found.number, body: newBody }).catch((error: unknown) => {
                      if (isNetworkError(error)) {
                        pile.state.queueOperation({ type: "update_pr", payload: { prNumber: found.number, body: newBody } });
                        warning = `--body is queued for #${found.number} (GitHub didn't answer); \`pile sync\` sends it`;
                      } else warning = `--body wasn't applied to #${found.number}: ${error instanceof Error ? error.message : String(error)}`;
                    });
                  }
                  const spent = newBody === undefined ? await finishOpen(branch, found, contentFor(branch)) : null;
                  if (warning) said.push(warning);
                  return { branch, prNumber: found.number, prUrl: found.html_url, created: false, ...(spent ? { draft: spent } : {}), ...(said.length > 0 ? { warning: said.join("; ") } : {}) };
                }
              }
              if (!isNetworkError(prErr)) throw prErr;
              // (This submit's create replaces one queued before for the branch: that one's base,
              // flags and text are out of date.)
              // (A PR known from before may since have been closed: queued as a create that, if it
              // finds that PR still open, changes it instead.)
              const known = existingPR?.number;
              const stored = knownPR.get(branch);
              if (known === undefined) {
                for (const op of pile.state.getPendingOps().operations) {
                  if (op.type === "create_pr" && (op.payload as { branch?: string }).branch === branch) pile.state.removeOperation(op.id);
                }
              }
              pile.state.queueOperation({
                type: known !== undefined ? "update_pr" : "create_pr",
                payload: known !== undefined
                  ? { prNumber: known, base: baseBranch, ...(branch === current && body !== undefined ? { body } : {}) }
                  : {
                      branch,
                      title: prTitle,
                      body: createBody,
                      base: baseBranch,
                      draft: draft ?? false,
                      reviewers,
                      ...(stored !== undefined ? { updateIfOpen: { prNumber: stored, base: baseBranch, ...(branch === current && body !== undefined ? { body } : {}) } } : {}),
                      // (`pile sync` finishes the PR from the draft once it's open.)
                      ...(saved ? { fromDraft: { titleFrom: content.titleFrom, bodyFrom } } : {}),
                    },
              });
              const note = known === undefined && saved ? queueNote(drafts, branch, content, saved?.assets.length ?? 0) : undefined;
              return { branch, operation: known !== undefined ? "update_pr" : "create_pr", ...(note ? { note } : {}) };
            }
          })
        );

        // A create queued offline earlier for a branch that has its PR now is out of date: dropped,
        // so \`pile sync\` doesn't act on it (its base and reviewers are from then).
        // (Its reviewers are asked on a PR pile opened from it; on another, the user is told.)
        const openedPRs = new Map(outcomes.flatMap((o) => (o && !("operation" in o) ? [[o.branch, o] as const] : [])));
        for (const op of pile.state.getPendingOps().operations) {
          const payload = op.payload as { branch?: string; title?: string; body?: string; reviewers?: unknown };
          const result = op.type === "create_pr" ? openedPRs.get(payload.branch ?? "") : undefined;
          if (!result) continue;
          pile.state.removeOperation(op.id);
          const asked = Array.isArray(payload.reviewers) ? (payload.reviewers as string[]) : [];
          if (asked.length === 0) continue;
          // (Created now, or known for pile's before it was finished; else asked of GitHub as it is.)
          // (A PR opened now has this run's reviewers: the queued ones are out of date.)
          if (result.created) continue;
          const known = ownPR.get(result.branch);
          const pr = known ? null : await github.prs.get(result.prNumber).catch(() => null);
          const ours = known || (!!pr && pr.title === payload.title && (pr.body ?? "") === (payload.body ?? ""));
          const note = ours
            ? await github.prs.requestReviewers(result.prNumber, asked).then(
                () => undefined,
                (error: unknown) => `Couldn't request ${asked.join(", ")} (queued earlier) on #${result.prNumber}: ${error instanceof Error ? error.message : String(error)}`,
              )
            : `${asked.join(", ")} (queued earlier with the create) weren't asked on #${result.prNumber}, which was already open`;
          if (note) result.warning = result.warning ? `${result.warning}; ${note}` : note;
        }

        // Record results in stack order (state writes are synchronous git config calls)
        plans.forEach(({ branch, existingPR }, i) => {
          const outcome = outcomes[i];
          if (outcome === null) {
            if (existingPR?.merged) pile.state.removeBranchRelationship(branch);
          } else if ("operation" in outcome) {
            queued.push(outcome);
          } else {
            pile.stack.setPRInfo(branch, outcome.prNumber, outcome.prUrl);
            prResults.push(outcome);
          }
        });

        // GitHub's native stack is the source of truth: register the chain from the trunk
        // up to this branch there, or say which branch keeps it from being one.
        let synced: StackSyncResult | null = null;
        if (queued.length === 0) {
          const known = new Map<string, KnownPR>(
            plans.map((plan, i) => {
              const outcome = outcomes[i];
              const state: KnownPR = outcome === null ? "merged" : "operation" in outcome ? "queued" : { number: outcome.prNumber, stack: plan.existingPR?.stack ?? null };
              return [plan.branch, state];
            }),
          );
          const found = await stackChain(pile, github, current, known);
          synced =
            "blocked" in found
              ? { action: "skipped", reason: found.blocked }
              : await syncStack(github.prs, found.chain, {
                  isSibling: (branch, parent) => pile.state.getParent(branch) === parent,
                });
        }
        setStackSync(synced);

        setResults(prResults);
        setQueuedResults(queued);
        setTrunk(trunk);

        // Build full stack PR list for display
        if (stack) {
          const allStackPRs: StackPR[] = [];
          for (const branch of branchesToSubmit) {
            const rel = pile.state.getBranchRelationship(branch);
            if (rel?.prNumber && rel?.prUrl) {
              const wasNew = prResults.some(r => r.branch === branch && r.created);
              allStackPRs.push({
                branch,
                prNumber: rel.prNumber,
                prUrl: rel.prUrl,
                isNew: wasNew,
                isCurrent: branch === current,
              });
            }
          }
          setStackPRs(allStackPRs);
        }

        if (options.json) {
          console.log(
            formatJson(createResult(true, { prs: prResults, queued, stack: synced }))
          );
          process.exit(0);
        }

        if (queued.length > 0 && prResults.length === 0) {
          setState("queued");
        } else {
          setState("success");
        }
      } catch (err) {
        let message = err instanceof Error ? err.message : String(err);
        const coded = err as { code?: unknown; hint?: string };

        // Provide helpful error messages for common issues
        if (message.includes("base") && message.includes("invalid")) {
          message = `Base branch "${trunk}" doesn't exist on GitHub. Push it first with: git push -u origin ${trunk}`;
        } else if (message.includes("Repository not found") || message.includes("Not Found")) {
          message = "Repository not found on GitHub. Make sure the remote is configured correctly.";
        }

        if (!options.interactive) {
          exitWithError(
            options,
            typeof coded?.code === "string"
              ? { code: coded.code, message, hint: coded.hint }
              : { ...toCommandError(err), message }
          );
        }
        setError(message);
        setState("error");
      }
    }

    submit();
  }, [stack, draft, title, body, reviewers, open, options.json, options.interactive]);

  if (options.json) {
    return <></>;
  }

  switch (state) {
    case "checking":
      return <Spinner label="Checking repository state..." />;
    case "pushing":
      return <Spinner label="Pushing branch..." />;
    case "creating_pr":
      return <Spinner label="Creating pull request..." />;
    case "updating_pr":
      return <Spinner label="Updating pull request..." />;
    case "submitting_stack":
      return <Spinner label="Submitting stack..." />;
    case "success":
      return (
        <Box flexDirection="column">
          {/* Show stack summary if submitting stack */}
          {stackPRs.length > 0 ? (
            <Box flexDirection="column">
              <SuccessMessage>Stack submitted</SuccessMessage>
              <Box flexDirection="column" marginTop={1}>
                <Text color="gray">  {trunk}</Text>
                {stackPRs.map((pr, index) => (
                  <Box key={pr.branch} flexDirection="column">
                    <Box>
                      <Text color="gray">  {"│"}</Text>
                    </Box>
                    <Box>
                      <Text color={pr.isCurrent ? "cyan" : "white"}>
                        {"  "}
                        {pr.isCurrent ? "●" : "○"} #{pr.prNumber} {pr.branch}
                        {pr.isNew && <Text color="green"> (new)</Text>}
                      </Text>
                    </Box>
                    <Box>
                      <Text color="gray">    </Text>
                      <Link url={pr.prUrl}>{pr.prUrl}</Link>
                    </Box>
                  </Box>
                ))}
              </Box>
            </Box>
          ) : (
            // Single PR result
            results.map((result) => (
              <Box key={result.branch} flexDirection="column">
                <SuccessMessage>
                  {result.created ? "Created" : "Updated"} PR #{result.prNumber} for{" "}
                  {result.branch}
                </SuccessMessage>
                <Box>
                  <Text>  </Text>
                  <Link url={result.prUrl}>{result.prUrl}</Link>
                </Box>
              </Box>
            ))
          )}
          <StackSyncLine result={stackSync} />
          {results.map((r) => r.warning && <WarningMessage key={`warn-${r.branch}`}>{r.warning}</WarningMessage>)}
          {results.map((r) =>
            r.draft?.kept ? (
              <WarningMessage key={`draft-${r.branch}`}>Draft for {r.branch} kept: {r.draft.kept}</WarningMessage>
            ) : (
              // (An earlier submit's PR, finished now.)
              r.draft?.used && !r.created && <InfoMessage key={`draft-${r.branch}`}>#{r.prNumber} now has the rest of its draft; the draft is done</InfoMessage>
            ),
          )}
          {queuedResults.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <InfoMessage>Queued for later (offline):</InfoMessage>
              {queuedResults.map((q) => (
                <Text key={q.branch} color="yellow">
                  {"  "}
                  {q.branch}
                  {q.note ? ` (${q.note})` : ""}
                </Text>
              ))}
              <Text color="gray">
                {"  "}Run `pile sync` when online to process.
              </Text>
            </Box>
          )}
        </Box>
      );
    case "queued":
      return (
        <Box flexDirection="column">
          <InfoMessage>Operations queued (offline mode)</InfoMessage>
          {queuedResults.map((q) => (
            <Text key={q.branch} color="yellow">
              {"  "}
              {q.branch} ({q.operation}){q.note ? `: ${q.note}` : ""}
            </Text>
          ))}
          <Text color="gray">
            Run `pile sync` when online to process pending operations.
          </Text>
        </Box>
      );
    case "no_github":
      return (
        <Box flexDirection="column">
          <ErrorMessage>GitHub not configured</ErrorMessage>
          <Text color="gray">
            Set GITHUB_TOKEN environment variable or run `gh auth login`
          </Text>
        </Box>
      );
    case "not_initialized":
      return (
        <ErrorMessage>Pile not initialized. Run `pile init` first.</ErrorMessage>
      );
    case "on_trunk":
      return (
        <WarningMessage>
          Cannot submit from trunk branch. Create a branch first.
        </WarningMessage>
      );
    case "error":
      return <ErrorMessage>{error}</ErrorMessage>;
    default:
      return <></>;
  }
}

/** What happened to the GitHub stack, under the PRs. */
function StackSyncLine({ result }: { result: StackSyncResult | null }): React.ReactElement | null {
  if (!result) return null;
  const list = (numbers: number[]) => numbers.map((n) => `#${n}`).join(" → ");
  switch (result.action) {
    case "created":
      return <Box marginTop={1}><SuccessMessage>GitHub stack #{result.stackNumber} created: {list(result.prs)}</SuccessMessage></Box>;
    case "extended":
      return <Box marginTop={1}><SuccessMessage>Added to GitHub stack #{result.stackNumber}: {list(result.prs)}</SuccessMessage></Box>;
    case "rebuilt":
      return <Box marginTop={1}><SuccessMessage>GitHub stack #{result.stackNumber} rebuilt in pile's order: {list(result.prs)}</SuccessMessage></Box>;
    case "unchanged":
      return <Box marginTop={1}><Text color="gray">  In GitHub stack #{result.stackNumber}: {list(result.prs)}</Text></Box>;
    case "diverged":
      return (
        <Box marginTop={1}>
          <WarningMessage>
            GitHub stacks can't branch: {list(result.outside)} stay{result.outside.length === 1 ? "s" : ""} outside GitHub stack #{result.stackNumber}, which holds a sibling branch
          </WarningMessage>
        </Box>
      );
    case "skipped":
      // One PR on the trunk is simply not a stack; anything else is worth saying.
      return result.reason.startsWith("a single") ? null : <Box marginTop={1}><WarningMessage>Not registered as a GitHub stack: {result.reason}</WarningMessage></Box>;
  }
}

