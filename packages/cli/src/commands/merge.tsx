import React, { useState, useEffect } from "react";
import { Box, Text } from "ink";
import { PileInstance, mapLimit } from "@pile/core";
import { GitHubInstance, PullRequest, parsePRNumber, type BlockingReason } from "@pile/github";
import { Spinner } from "../components/Spinner.js";
import { SuccessMessage, WarningMessage } from "../components/Message.js";
import {
  CommandError,
  OutputOptions,
  exitWithError,
  formatJson,
  createResult,
} from "../utils/output.js";
import {
  FailureMessage,
  openPRContext,
  reportFailure,
  resolveTargetPR,
} from "../utils/pr-target.js";
import { getMergeSuccessMessage, getRiskyTimeWarning } from "../utils/fun.js";
import { cleanupMergedBranch } from "../utils/merge-cleanup.js";
import { mergeRules, mergingNow, planStackMerge, readStep, type StackPR } from "../utils/merge-plan.js";

export interface MergeCommandProps {
  /** Branch, PR number, #number or PR URL. Default: current branch. */
  target?: string;
  force?: boolean;
  options: OutputOptions;
}

interface MergedPR {
  branch: string;
  prNumber: number;
  title: string;
}

interface BlockedPR {
  branch: string;
  prNumber: number;
  title: string;
  reasons: BlockingReason[];
}

type State = "checking" | "merging" | "cleaning" | "success" | "queued" | "blocked" | "no_pr" | "error";

function getReasonIcon(type: BlockingReason["type"]): { icon: string; color: string } {
  switch (type) {
    case "checks":
      return { icon: "○", color: "yellow" };
    case "reviews":
      return { icon: "!", color: "red" };
    case "conflicts":
      return { icon: "✗", color: "red" };
    case "blocked":
      return { icon: "⊘", color: "red" };
    case "draft":
      return { icon: "◐", color: "gray" };
    default:
      return { icon: "?", color: "gray" };
  }
}

/** What didn't block the merge but is worth knowing (optional checks failing, say). */
function Warnings({ warnings }: { warnings: string[] }): React.ReactElement | null {
  if (warnings.length === 0) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      {warnings.map((warning, i) => (
        <Box key={i}>
          <Text color="yellow">  ! </Text>
          <Text>{warning}</Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * The PR for a branch with reviews and checks, or null. The PR number pile stored at
 * submit time wins (it survives renames); otherwise the newest PR for the branch.
 */
async function findBranchPR(
  pile: PileInstance,
  github: GitHubInstance,
  branch: string,
): Promise<PullRequest | null> {
  const stored = pile.state.getBranchRelationship(branch)?.prNumber;
  if (stored) {
    try {
      return await github.prs.getEnriched(stored);
    } catch {
      // The stored PR may have been deleted; fall back to a lookup by branch.
    }
  }
  const found = await github.prs.findByBranchAnyState(branch);
  return found ? github.prs.getEnriched(found.number) : null;
}

export function MergeCommand({
  target,
  force,
  options,
}: MergeCommandProps): React.ReactElement {
  const [state, setState] = useState<State>("checking");
  const [failure, setFailure] = useState<CommandError | null>(null);
  const [currentMerging, setCurrentMerging] = useState<string>("");
  const [mergedPRs, setMergedPRs] = useState<MergedPR[]>([]);
  const [blockedPR, setBlockedPR] = useState<BlockedPR | null>(null);
  const [mergeMethod, setMergeMethod] = useState<string>("squash");
  const [nativeStack, setNativeStack] = useState<number | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  useEffect(() => {
    async function mergeStack() {
      try {
        const context = await openPRContext(target);
        const { pile, github, trunk, currentBranch } = context;
        const method = pile.state.getConfig()?.mergeMethod ?? "squash";
        setMergeMethod(method);

        // The branch whose stack is merged: the current branch, a named branch, or the
        // head branch of a PR given by number or URL.
        const targetBranch =
          target && parsePRNumber(target) !== null
            ? (await resolveTargetPR(context, target)).pr.head.ref
            : target ?? currentBranch;

        // Merge the stack from the bottom up to (and including) the target branch.
        const stackBranches = pile.stack.getAncestry(targetBranch);
        // Where it lands, and whose rules judge it. (A stack pile tracks on a branch it
        // doesn't, such as a release branch, isn't told apart from one on a teammate's
        // branch: that root is in the stack and, without an open PR, the merge stops.)
        const landsOn = trunk;
        const merged: MergedPR[] = [];
        let nativeStackNumber: number | null = null;

        // (Bottom first, as in the stack: merged ones higher up may be cleaned up early.)
        const sortMerged = () => merged.sort((a, b) => stackBranches.indexOf(a.branch) - stackBranches.indexOf(b.branch));
        const block = (branch: string, pr: PullRequest, reasons: BlockingReason[], warnings: string[] = []) => {
          setWarnings(warnings);
          sortMerged();
          setBlockedPR({ branch, prNumber: pr.number, title: pr.title, reasons });
          setMergedPRs(merged);
          if (options.json || !options.interactive) {
            exitWithError(options, {
              code: "MERGE_BLOCKED",
              message: `PR #${pr.number} cannot be merged: ${reasons.map((r) => r.message).join("; ")}`,
              hint: "Run `pile status` for details, or `pile merge --force` to merge anyway.",
              data: {
                merged,
                blockedAt: { branch, prNumber: pr.number, blocking: reasons },
                ...(warnings.length && { warnings }),
              },
            });
          }
          process.exitCode = 1;
          setState("blocked");
        };
        const noOpenPR = (branch: string) => {
          sortMerged();
          const error: CommandError = {
            code: "NO_OPEN_PR",
            message: `No open PR found for branch: ${branch}`,
            hint: "Run `pile submit -s` to create PRs for the stack.",
            data: { merged },
          };
          if (options.json || !options.interactive) exitWithError(options, error);
          process.exitCode = 1;
          setFailure(error);
          setMergedPRs(merged);
          setState("no_pr");
        };

        // PRs already merged at the bottom are cleaned up; every other one must be open.
        // (Merged ones higher up are cleaned up only once the merge goes ahead: a merge that's
        // blocked changes nothing above what was already done.)
        // (A few at a time: each is several reads, and a burst trips GitHub's secondary limit.)
        const found = await mapLimit(stackBranches, 4, (b) => findBranchPR(pile, github, b));
        const bottomMerged = found.findIndex((pr) => !pr?.merged);
        const leading = bottomMerged < 0 ? stackBranches.length : bottomMerged;
        const cleanUp = async (i: number) => {
          await cleanupMergedBranch(pile, github, stackBranches[i], landsOn);
          merged.push({ branch: stackBranches[i], prNumber: found[i]!.number, title: found[i]!.title });
        };
        for (let i = 0; i < leading; i++) await cleanUp(i);
        // (A cleanup moves the PRs above onto the trunk: read them as they are now. One merged
        // meanwhile, on GitHub, is cleaned up with the other merged ones above.)
        if (merged.length) {
          const reread = await mapLimit(stackBranches, 4, (b, i) => (found[i]?.merged ? Promise.resolve(found[i]) : findBranchPR(pile, github, b)));
          reread.forEach((pr, i) => (found[i] = pr));
        }
        const openBranches = stackBranches.filter((_, i) => readStep(found[i]) !== "merged");
        const missing = openBranches.find((b) => readStep(found[stackBranches.indexOf(b)]) === "missing");
        if (missing) return noOpenPR(missing);
        const entries: StackPR[] = openBranches.map((branch) => ({ branch, pr: found[stackBranches.indexOf(branch)]! }));

        // Judged by the rules of the branch it lands on, as the review app's merge button
        // judges it, before anything is merged: nothing is merged if any PR can't be.
        const required = await mergeRules(github, landsOn);
        let plan = planStackMerge(entries, { required, landsOn });
        setWarnings(plan.warnings);
        if (plan.blocked && !force) return block(plan.blocked.branch, plan.blocked.pr, plan.blocked.reasons, plan.warnings);
        for (let i = leading; i < stackBranches.length; i++) if (found[i]?.merged) await cleanUp(i);

        for (const [index, entry] of entries.entries()) {
          const branchToMerge = entry.branch;
          setCurrentMerging(branchToMerge);
          // (After a merge below, read again: its base and GitHub's view of it moved.)
          const pr = index === 0 ? entry.pr : await findBranchPR(pile, github, branchToMerge);
          const step = readStep(pr);
          if (step === "missing") return noOpenPR(branchToMerge);
          if (step === "merged") {
            // (Merged meanwhile, on GitHub: auto-merge, say. Cleaned up, and on to the next.)
            await cleanupMergedBranch(pile, github, branchToMerge, landsOn);
            merged.push({ branch: branchToMerge, prNumber: pr!.number, title: pr!.title });
            continue;
          }
          if (!pr) return noOpenPR(branchToMerge);

          // A PR in a native GitHub stack can only be merged through GitHub's async
          // endpoint, which merges it and every open PR below it atomically.
          if (pr.stack) {
            const remaining = entries.slice(index).map((e) => e.branch);
            // (Every one read again, this one too: judged as they are when merged.)
            const found = await mapLimit(remaining, 4, (b) => findBranchPR(pile, github, b));
            const stackEntries = remaining.map((branch, i) => ({ branch, pr: found[i] }));

            const outside = stackEntries.find(
              (e) => !e.pr || e.pr.state !== "open" || e.pr.stack?.number !== pr.stack!.number,
            );
            if (outside) {
              const error: CommandError = {
                code: "NOT_IN_STACK",
                message: `${outside.branch} has no open PR in GitHub stack #${pr.stack.number}, so the stack can't be merged up to ${targetBranch} in one step.`,
                hint: "Merge up to the branch below it, or add its PR to the stack on GitHub.",
                data: { merged, stack: pr.stack.number, branch: outside.branch },
              };
              if (options.json || !options.interactive) exitWithError(options, error);
              process.exitCode = 1;
              setFailure(error);
              setMergedPRs(merged);
              setState("error");
              return;
            }

            // (Judged above with the rest; again as just read, which GitHub's merge is
            // pinned to: a push since the first read isn't merged unseen.)
            if (!force) {
              const again = planStackMerge(stackEntries as StackPR[], { required, landsOn });
              if (again.blocked) return block(again.blocked.branch, again.blocked.pr, again.blocked.reasons, again.warnings);
              // (What's said after the merge is about these reads.)
              plan = planStackMerge([...entries.slice(0, index), ...(stackEntries as StackPR[])], { required, landsOn });
              setWarnings(plan.warnings);
            }
            if (force) {
              for (const e of stackEntries.filter((e) => e.pr!.draft)) {
                await github.prs.markReadyForReview(e.pr!.number);
              }
            }

            const top = stackEntries[stackEntries.length - 1];
            nativeStackNumber = pr.stack.number;
            setNativeStack(pr.stack.number);
            setCurrentMerging(`${stackEntries.length} PR${stackEntries.length === 1 ? "" : "s"} up to ${top.branch}`);
            setState("merging");
            const result = await github.prs.mergeAsyncAndWait(top.pr!.number, method, { sha: top.pr!.head.sha });

            if (result.status === "enqueued") {
              const queued = stackEntries.map((e) => ({ branch: e.branch, prNumber: e.pr!.number, title: e.pr!.title }));
              setMergedPRs(queued);
              if (options.json) {
                console.log(formatJson(createResult(true, {
                  merged: [],
                  queued: queued.map((q) => ({ branch: q.branch, prNumber: q.prNumber })),
                  mergeMethod: method,
                  target: target ?? null,
                  stack: pr.stack.number,
                  ...(plan.warnings.length && { warnings: plan.warnings }),
                })));
                process.exit(0);
              }
              setState("queued");
              return;
            }

            const mergedNumbers = new Set((await github.prs.getMergedInStack(pr.stack.number)).map((m) => m.number));
            setState("cleaning");
            for (const e of stackEntries) {
              if (!mergedNumbers.has(e.pr!.number)) continue;
              merged.push({ branch: e.branch, prNumber: e.pr!.number, title: e.pr!.title });
              // GitHub retargets and rebases the PRs above; only local state needs updating.
              await cleanupMergedBranch(pile, github, e.branch, landsOn, false);
            }
            break;
          }

          // A stack merge lands every PR where the stack lands (the trunk). One still based
          // on the branch below (just merged) would land there instead, so move it first,
          // and stop rather than merge it anywhere else.
          if (pr.base.ref !== landsOn) {
            try {
              await github.prs.update({ number: pr.number, base: landsOn });
            } catch (retargetErr) {
              const error: CommandError = {
                code: "NOT_ON_TRUNK",
                message: `#${pr.number} is based on ${pr.base.ref}, and GitHub refused to move it onto ${landsOn}: ${retargetErr instanceof Error ? retargetErr.message : String(retargetErr)}`,
                hint: `Nothing more was merged. Change the PR's base to ${landsOn} on GitHub, then run \`pile merge\` again.`,
                data: { merged },
              };
              if (options.json || !options.interactive) exitWithError(options, error);
              process.exitCode = 1;
              setFailure(error);
              setMergedPRs(merged);
              setState("error");
              return;
            }
          }

          // Checks and reviews come from the enriched PR, so they actually gate the merge.
          const reasons = mergingNow(pr, required, index > 0);

          if (reasons.length > 0 && !force) {
            return block(branchToMerge, pr, reasons, plan.warnings);
          }

          // A forced merge of a draft has to mark it ready first (GraphQL only).
          if (force && pr.draft) {
            await github.prs.markReadyForReview(pr.number);
          }

          // Merge the PR. Right after a retarget GitHub may still be recomputing it, and
          // says the base was modified: wait a moment and try again.
          setState("merging");
          for (let attempt = 1; ; attempt++) {
            try {
              // (At the head judged: a push since isn't merged unseen; GitHub refuses it.)
              await github.prs.merge(pr.number, method, pr.head.sha);
              break;
            } catch (mergeErr) {
              const message = mergeErr instanceof Error ? mergeErr.message : "";
              // (Pushed to since it was judged: not merged, nothing more is.)
              if (/head branch was modified/i.test(message))
                return block(branchToMerge, pr, [{ type: "blocked", message: "Pushed to since its checks were judged: run `pile merge` again" }], plan.warnings);
              if (attempt >= 5 || !/base branch was modified|not mergeable/i.test(message)) throw mergeErr;
              await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
            }
          }

          merged.push({ branch: branchToMerge, prNumber: pr.number, title: pr.title });

          // Clean up the merged branch
          setState("cleaning");
          await cleanupMergedBranch(pile, github, branchToMerge, landsOn);
        }

        // Update the trunk the stack landed on. Only leave
        // the current branch if it was just merged.
        await pile.git.fetch(true);
        const currentMerged = merged.some((m) => m.branch === currentBranch);
        if (currentMerged) {
          await pile.git.checkout(landsOn);
          try {
            await pile.git.pull(landsOn);
          } catch {
            // Might fail if not tracking
          }
        } else {
          await pile.git.fastForward(landsOn);
        }

        // Delete branches that could not be deleted during cleanup because they
        // were checked out.
        for (const pr of merged) {
          try {
            await pile.git.deleteBranch(pr.branch, true);
          } catch {
            // Branch might already be deleted or other issue
          }
        }

        sortMerged();
        setMergedPRs(merged);

        if (options.json) {
          console.log(
            formatJson(
              createResult(true, {
                merged: merged.map((m) => ({
                  branch: m.branch,
                  prNumber: m.prNumber,
                })),
                mergeMethod: method,
                target: target ?? null,
                stack: nativeStackNumber,
                ...(plan.warnings.length && { warnings: plan.warnings }),
              })
            )
          );
          process.exit(0);
        }

        setState("success");
      } catch (err) {
        setFailure(reportFailure(options, err));
        setState("error");
      }
    }

    mergeStack();
  }, [options.json, force, target]);

  if (options.json) {
    return <></>;
  }

  switch (state) {
    case "checking":
      return <Spinner label="Checking stack..." />;
    case "merging":
      return (
        <Spinner
          label={nativeStack ? `Merging ${currentMerging} (GitHub stack #${nativeStack})...` : `Merging ${currentMerging}...`}
        />
      );
    case "queued":
      return (
        <Box flexDirection="column">
          <SuccessMessage>
            Added {mergedPRs.length} PR{mergedPRs.length !== 1 ? "s" : ""} to the merge queue
          </SuccessMessage>
          <Text color="gray">  Run `pile sync` once GitHub has merged them.</Text>
        </Box>
      );
    case "cleaning":
      return <Spinner label={`Cleaning up ${currentMerging}...`} />;
    case "success":
      return (
        <Box flexDirection="column">
          <SuccessMessage>
            Merged {mergedPRs.length} PR{mergedPRs.length !== 1 ? "s" : ""} in stack
          </SuccessMessage>
          <Box flexDirection="column" marginTop={1}>
            {mergedPRs.map((pr) => (
              <Box key={pr.branch}>
                <Text color="green">  ✓ </Text>
                <Text>#{pr.prNumber} {pr.branch}</Text>
              </Box>
            ))}
          </Box>
          <Warnings warnings={warnings} />
          <Box marginTop={1}>
            <Text color="gray">  {getMergeSuccessMessage()} </Text>
          </Box>
        </Box>
      );
    case "blocked":
      return (
        <Box flexDirection="column">
          {mergedPRs.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <SuccessMessage>
                Merged {mergedPRs.length} PR{mergedPRs.length !== 1 ? "s" : ""}
              </SuccessMessage>
              {mergedPRs.map((pr) => (
                <Box key={pr.branch}>
                  <Text color="green">  ✓ </Text>
                  <Text>#{pr.prNumber} {pr.branch}</Text>
                </Box>
              ))}
            </Box>
          )}
          <WarningMessage>
            PR #{blockedPR?.prNumber} cannot be merged
          </WarningMessage>
          <Text color="gray">  {blockedPR?.branch}: {blockedPR?.title}</Text>
          <Box flexDirection="column" marginTop={1}>
            {blockedPR?.reasons.map((reason, i) => {
              const { icon, color } = getReasonIcon(reason.type);
              return (
                <Box key={i}>
                  <Text color={color}>  {icon} </Text>
                  <Text>{reason.message}</Text>
                </Box>
              );
            })}
          </Box>
          <Warnings warnings={warnings} />
          <Box marginTop={1}>
            <Text color="gray">  Run `pile status` for more details</Text>
          </Box>
          <Box>
            <Text color="gray">  Use `pile merge --force` to merge anyway</Text>
          </Box>
        </Box>
      );
    case "no_pr":
      return (
        <Box flexDirection="column">
          {mergedPRs.length > 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <SuccessMessage>
                Merged {mergedPRs.length} PR{mergedPRs.length !== 1 ? "s" : ""}
              </SuccessMessage>
              {mergedPRs.map((pr) => (
                <Box key={pr.branch}>
                  <Text color="green">  ✓ </Text>
                  <Text>#{pr.prNumber} {pr.branch}</Text>
                </Box>
              ))}
            </Box>
          )}
          <WarningMessage>{failure?.message ?? "No open PR for branch in stack"}</WarningMessage>
          <Text color="gray">Run `pile submit -s` to create PRs for the stack.</Text>
        </Box>
      );
    case "error":
      return failure ? <FailureMessage failure={failure} /> : <></>;
    default:
      return <></>;
  }
}
