import { PendingOps, PendingOperation } from "@pile/core";
import { PROperations } from "./pr.js";
import { PRCacheManager } from "./cache.js";

export interface QueueProcessorConfig {
  prs: PROperations;
  cache: PRCacheManager;
  maxRetries: number;
  /** Whether pile opened this branch's open PR (a draft notes it), for a replay cut off after the create. */
  ownsPR?: (branch: string, number: number) => boolean;
}

export interface ProcessResult {
  processed: number;
  failed: number;
  results: Array<{
    operation: PendingOperation;
    success: boolean;
    error?: string;
    /** The PR a create_pr opened (or found already open: \`existed\`). */
    pr?: { number: number; title: string; body: string | null; existed?: boolean; note?: string };
  }>;
}

export class OfflineQueueProcessor {
  private prs: PROperations;
  private cache: PRCacheManager;
  private maxRetries: number;
  private ownsPR?: (branch: string, number: number) => boolean;

  constructor(config: QueueProcessorConfig) {
    this.prs = config.prs;
    this.cache = config.cache;
    this.maxRetries = config.maxRetries;
    this.ownsPR = config.ownsPR;
  }

  async process(
    ops: PendingOps,
    onOperationComplete: (id: string, success: boolean) => void,
    onOperationRetry: (id: string) => void,
    /**
     * Run for each op that went through, before it leaves the queue (a PR opened from a
     * draft is finished from it here: cut off before that, the op is still queued and the
     * next replay finds its PR). Its own failures are its own to report.
     */
    afterSuccess?: (operation: PendingOperation, pr: ProcessResult["results"][number]["pr"]) => Promise<void>
  ): Promise<ProcessResult> {
    const results: ProcessResult["results"] = [];
    let processed = 0;
    let failed = 0;

    for (const op of ops.operations) {
      if (op.retries >= this.maxRetries) {
        failed++;
        results.push({
          operation: op,
          success: false,
          error: "Max retries exceeded",
        });
        continue;
      }

      try {
        const pr = await this.processOperation(op);
        processed++;
        results.push({ operation: op, success: true, ...(pr ? { pr } : {}) });
        await afterSuccess?.(op, pr ?? undefined).catch(() => {});
        onOperationComplete(op.id, true);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);

        if (this.isRetryableError(error)) {
          onOperationRetry(op.id);
          results.push({
            operation: op,
            success: false,
            error: `Will retry: ${errorMessage}`,
          });
        } else {
          failed++;
          results.push({
            operation: op,
            success: false,
            error: errorMessage,
          });
          onOperationComplete(op.id, false);
        }
      }
    }

    return { processed, failed, results };
  }

  private async processOperation(op: PendingOperation): Promise<{ number: number; title: string; body: string | null; existed?: boolean; note?: string } | void> {
    const payload = op.payload as Record<string, unknown>;

    switch (op.type) {
      case "create_pr":
        return this.processCreatePR(payload);
      case "update_pr":
        await this.processUpdatePR(payload);
        break;
      case "push":
        // Push operations are handled by git, not here
        break;
      case "merge":
        await this.prs.merge(
          payload.prNumber as number,
          (payload.method as "merge" | "squash" | "rebase") ?? "squash"
        );
        break;
      case "submit_review":
        // Review submission would go here
        break;
      default:
        throw new Error(`Unknown operation type: ${op.type}`);
    }
  }

  private async processCreatePR(payload: Record<string, unknown>): Promise<{ number: number; title: string; body: string | null; existed?: boolean; note?: string }> {
    // Queued while GitHub couldn't be asked whether the branch had a PR: if it has, that's the one.
    const open = await this.prs.findByBranch(payload.branch as string);
    // (Queued for a PR known from before, in case it was still open: then it's changed, as asked.)
    const update = payload.updateIfOpen as { prNumber?: unknown; base?: unknown; body?: unknown } | undefined;
    if (open && update && update.prNumber === open.number) {
      const changed = await this.prs.update({
        number: open.number,
        ...(typeof update.base === "string" && open.base.ref !== update.base ? { base: update.base } : {}),
        ...(typeof update.body === "string" ? { body: update.body } : {}),
      });
      this.cache.cachePR(changed);
      return { number: open.number, title: changed.title, body: changed.body, existed: true };
    }
    if (open) {
      // Someone's PR is left alone: the queue's base and reviewers are from when it was
      // queued, and may be out of date (\`pile submit\` sets the base from the stack as it is
      // now). One an earlier try of this op opened (it says what the op does) still gets the
      // reviewers that try didn't get to.
      const ours = (open.title === payload.title && (open.body ?? "") === String(payload.body ?? "")) || !!this.ownsPR?.(payload.branch as string, open.number);
      const note = ours
        ? await this.askReviewers(open.number, payload.reviewers)
        : `#${open.number} was already open for ${String(payload.branch)}, so the queued PR wasn't opened${Array.isArray(payload.reviewers) && payload.reviewers.length > 0 ? ` (and ${payload.reviewers.join(", ")} weren't asked)` : ""}`;
      this.cache.cachePR(open);
      return { number: open.number, title: open.title, body: open.body, existed: true, ...(note ? { note } : {}) };
    }
    const pr = await this.prs.create({
      title: payload.title as string,
      body: payload.body as string | undefined,
      head: payload.branch as string,
      base: payload.base as string,
      draft: payload.draft as boolean | undefined,
    });

    this.cache.cachePR(pr);

    const note = await this.askReviewers(pr.number, payload.reviewers);
    return { number: pr.number, title: pr.title, body: pr.body, ...(note ? { note } : {}) };
  }

  /**
   * Asks the queued reviewers. A network failure fails the op (it's retried, and the replay
   * asks again); a reviewer GitHub won't take (not a collaborator, say) doesn't, or it would
   * fail on every replay: it comes back as a note to show.
   */
  private async askReviewers(number: number, reviewers: unknown): Promise<string | undefined> {
    if (!Array.isArray(reviewers) || reviewers.length === 0) return undefined;
    try {
      await this.prs.requestReviewers(number, reviewers as string[]);
      return undefined;
    } catch (error) {
      if (this.isRetryableError(error)) throw error;
      return `Couldn't request ${reviewers.join(", ")} on #${number}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async processUpdatePR(payload: Record<string, unknown>): Promise<void> {
    const pr = await this.prs.update({
      number: payload.prNumber as number,
      title: payload.title as string | undefined,
      body: payload.body as string | undefined,
      base: payload.base as string | undefined,
    });

    this.cache.cachePR(pr);
  }

  private isRetryableError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;

    const message = error.message.toLowerCase();
    return (
      message.includes("network") ||
      message.includes("enotfound") ||
      message.includes("econnrefused") ||
      message.includes("timeout") ||
      message.includes("socket") ||
      message.includes("unable to resolve") ||
      message.includes("rate limit")
    );
  }
}

export function createQueueProcessor(config: QueueProcessorConfig): OfflineQueueProcessor {
  return new OfflineQueueProcessor(config);
}
