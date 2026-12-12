// Types
export {
  type GitHubConfig,
  type PullRequest,
  type Review,
  type CheckStatus,
  type CreatePRParams,
  type UpdatePRParams,
  type PRStatus,
  type PRStackInfo,
  type PRComment,
  type AsyncMergeResult,
  getPRStatus,
} from "./types.js";

// Merge rules
export { blockingReasons, getBlockingReasons, judgeChecks, mergeWarnings, notRunReason, unreadReason, type BlockingReason, type MergeSignals } from "./merge-rules.js";
export { asOnTrunk, fetchRequiredChecks, isRequired, requiredSummary, type CheckOutcome, type NamedCheck, type RequiredChecks, type RequiredSummary } from "./required-checks.js";
export { checkRunOutcome, readCommitChecks, statusOutcome, type RawCheckRun, type RawStatus } from "./checks.js";

// Client
export {
  GitHubClient,
  createGitHubClient,
  createOctokit,
  GITHUB_API_VERSION,
  getGitHubToken,
  parseGitRemote,
  getGitHubConfig,
  createGitHubRepo,
  getGitHubUserInfo,
  type CreateRepoOptions,
  type CreateRepoResult,
  type GitHubOrg,
  type GitHubUser,
} from "./client.js";

// PR operations
export { PROperations, createPROperations, type AsyncMergeOptions, type DraftState, type NativeStack } from "./pr.js";

// Auto-merge
export { AUTO_MERGE_OFF, enableAutoMerge, disableAutoMerge, type AutoMergeMethod, type AutoMergeRequest } from "./auto-merge.js";

// Native GitHub stacks
export { syncStack, type StackLink, type StackSyncResult } from "./stacks.js";

// Cache
export { PRCacheManager, createPRCacheManager, type CachedPR } from "./cache.js";

// Queue processor
export {
  OfflineQueueProcessor,
  createQueueProcessor,
  type QueueProcessorConfig,
  type ProcessResult,
} from "./queue.js";

// GitHub instance
export { createGitHub, type GitHubInstance } from "./github.js";

// Errors
export { PileGitHubError, isGraphQLUnavailable, withGraphQL, parsePRNumber } from "./errors.js";
