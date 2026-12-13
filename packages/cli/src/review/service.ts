import { dirname } from "node:path";
import type { Octokit } from "@octokit/rest";
import { mapLimit, NotesBusyError, type PileInstance } from "@pile/core";
import { asOnTrunk, AUTO_MERGE_OFF, blockingReasons, disableAutoMerge, enableAutoMerge, fetchRequiredChecks, isGraphQLUnavailable, isRequired, mergeWarnings, notRunReason, unreadReason, type RequiredChecks, PileGitHubError, type GitHubInstance, type MergeSignals } from "@pile/github";
import type {
  AutoMerge,
  Detail,
  FileContent,
  Inbox,
  InboxGroup,
  InboxItem,
  ItemRef,
  MergeInfo,
  MergeRequest,
  MergeResult,
  NewNoteRequest,
  AgentNote,
  PRState,
  PRUpdate,
  RepoOptions,
  RerunRequest,
  ReviewRequest,
  Session,
  ChecksSummary,
  CheckRun,
  StackEntry,
  StackPosition,
} from "@pile/review-web/api";
import {
  apiUsage,
  enableEtagCache,
  fetchChecks,
  readChecks,
  fetchFiles,
  fetchInlineComments,
  fetchReviews,
  fetchTimeline,
  fetchTimelineParts,
  latestReviews,
  mapPRs,
  person,
  reviewDecision,
  reviewerStates,
  summarizeChecks,
  type Repo,
} from "./github-data.js";
import { diffStats, localCommits, localFiles, localState } from "./local-data.js";
import { cleanupMergedBranch } from "../utils/merge-cleanup.js";
import { checksFromNode, fetchInboxGraphQL, fetchPRGraphQL, listedFromNode, prsByNumberGraphQL, reviewsFromNode, searchPRsGraphQL, stackNeighboursGraphQL, type InboxNode } from "./github-graphql.js";

type ListedPR = Awaited<ReturnType<Octokit["pulls"]["list"]>>["data"][number];
type FullPR = Awaited<ReturnType<Octokit["pulls"]["get"]>>["data"] & {
  body_html?: string;
  /** From GraphQL: whether the viewer may edit the title and description. */
  viewer_can_update?: boolean;
  /** From GraphQL: whether GitHub would turn on auto-merge for the viewer now (false while it's on). */
  viewer_can_enable_auto_merge?: boolean;
  stack?: { number: number; position: number; size: number } | null;
};

import { ReviewError } from "./errors.js";
import { AutoMergeSeen, SEARCH_LAG_MS, Writes, type ReadTime } from "./writes.js";
import { AttachmentStore, ghWithAttachments, videosAsPlayers, type Attachment } from "./attachments.js";
import { videoLabels } from "../utils/draft-submit.js";
import { DraftStore, type Draft, type DraftAsset } from "../utils/drafts.js";
export { ReviewError };

/** Requests budget knobs: see test/rate-budget.test.ts for what they cost. */
const SHARED_READ_MS = 10_000;
const WARM_LIMIT = 8;
const LOW_QUOTA = 300;
const GRAPHQL_RETRY_MS = 10 * 60_000;
/** How long the list of open PRs (one GraphQL query) is shared by the inbox and PR pages. */
/** How long a branch's stack neighbours are trusted before GitHub is asked again. */
const STACK_LINKS_MS = 60_000;
const OPEN_PRS_MS = 15_000;
/** After a background refresh fails (quota, outage), the cached answer stands this long. */
const RETRY_FAILED_MS = 30_000;
/** How long after a PR last changed a required check that hasn't reported is looked for. */
const AWAIT_REQUIRED_MS = 15 * 60_000;
/** ...and after that, how often. */
const SLOW_RECHECK_MS = 5 * 60_000;
/** How many branches' rules the inbox reads to judge its rows (the default branch, release branches). */
const MAX_LANDINGS = 8;
/** How long a read of a branch's rules is waited on. */
const RULES_TIMEOUT_MS = 5_000;
/** How long a read still on its way is shared before another is started. */
const PENDING_SHARE_MS = 60_000;
const PENDING_CHECKS_MS = 60_000;
/** How long a page waits for a draft/ready change to it that's on its way. */
const DRAFT_WAIT_MS = 5_000;
/** How often the inbox is rebuilt from GitHub; much less often when the quota runs low. */
const INBOX_FRESH_MS = 20_000;
const INBOX_FRESH_LOW_QUOTA_MS = 5 * 60_000;

const prState = (pr: { state: string; draft?: boolean; merged_at?: string | null }): PRState =>
  pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";

/**
 * Everything the review app shows, from GitHub (REST) and from local git. Works
 * without GitHub too: then only local branches are listed.
 */
export class ReviewService {
  private readonly octokit: Octokit | null;
  private readonly repo: Repo | null;
  private viewerPromise: Promise<{ login: string; avatar_url: string } | null> | null = null;
  /** GitHub reads shared by the inbox, PR pages and stacks for a few seconds (see `recent`). */
  private recentReads = new Map<string, { at: number; value: Promise<unknown> }>();
  /** Each PR as last enriched for the inbox, so unchanged PRs cost no requests. */
  private enriched = new Map<number, { version: string; item: InboxItem; pending: boolean; recheckMs?: number; incomplete?: boolean; at: number }>();
  /** PR pages already warmed, by version, so each is prepared once per change. */
  private warmed = new Map<string, string>();
  private warmedOnce = false;
  /** GraphQL reads (fewer, richer queries); off when unavailable, until `graphqlOffUntil`. */
  private graphqlOffUntil = 0;
  private graphqlOffReason: string | null = null;
  /** GraphQL refused outright (blocked here), not just failing for a moment. */
  private graphqlBlocked = false;
  /** Until when the auto-merge mutation itself was found blocked. */
  private autoMergeBlockedUntil = 0;
  /** The inbox query's PRs, by number: inbox rows and stack entries come from these. */
  private inboxNodes = new Map<number, InboxNode>();
  private graphqlViewer: { login: string; avatar_url: string } | null = null;
  /** PRs requesting your review (directly or from one of your teams), per GraphQL search. */
  private reviewRequested = new Set<number>();
  /** Set when GitHub search returns nothing for a repo with open PRs: list them instead. */
  private searchUnreliable = false;
  private teamsPromise: Promise<Set<string>> | null = null;
  /** `at`: when it was had (it's shared for OPEN_PRS_MS from then); `readAt`: when it was asked for. */
  private openPRs: { at: number; readAt: number; prs: Promise<ListedPR[]> } | null = null;
  /** Others' PRs found around a PR page's stack, outside the inbox's searches. */
  private stackExtras = new Map<number, ListedPR>();
  /** When each of those was read (their auto-merge may be from then). */
  private extrasReadAt = new Map<number, ReadTime>();
  /** Each PR's GitHub stack, as last read: its PRs, bottom first (an auto-merge covers those below it). */
  private nativeLines = new Map<number, number[]>();
  /** Open PRs based on a branch (`c:branch`) or with it as head (`p:branch`), as last asked. */
  private stackLinks = new Map<string, { at: number; prs: ListedPR[] }>();
  private attachmentStore: AttachmentStore | null = null;
  /** Per PR page: whether its stack's trunk requires a review (set by its stack read). */
  // (Each page sets its own just before its merge card reads it; never cleared under it.)
  private trunkReview = new Map<number, boolean>();
  /** Inbox rows' checks read by name (see namedInboxChecks), by head commit and rules. */
  private namedChecks = new Map<string, { at: number; summary: ChecksSummary; fromState: boolean }>();
  /** When each branch's rules last failed to read (not waited on again for a while). */
  private rulesFailedAt = new Map<string, number>();
  /** Each branch's rules as last read (stand in while a re-read fails). */
  private lastRules = new Map<string, RequiredChecks | null>();
  /** The nodes behind those: reviews and check counts for others' stack entries. */
  private stackNodes = new Map<number, InboxNode>();

  /** GitHub's last review verdict per PR, from GraphQL, and the PR's updatedAt it's for. */
  private verdicts = new Map<number, { decision: string | null; updatedAt: string | undefined }>();

  /**
   * The PR with GitHub's own review verdict. REST reads (pulls.get, search, the stack
   * lookups, and everything while GraphQL is failing) don't carry it: then it's the latest
   * GraphQL read's (the inbox's or the stack's), else the last one seen while the PR hasn't
   * changed since (a review or a request changes its updatedAt). Without this, a page or
   * stack entry judged reviews itself ("a reviewer is still requested") while the inbox
   * showed GitHub's "approved", and a PR into the trunk that GitHub blocks for want of a
   * review didn't block a stack merge.
   */
  private withDecision<T extends { number: number }>(pr: T): T {
    const own = (pr as { review_decision?: string | null }).review_decision;
    const updatedAt = (pr as { updated_at?: string }).updated_at;
    if (own !== undefined) {
      this.verdicts.delete(pr.number); // (re-inserted: the oldest go first)
      this.verdicts.set(pr.number, { decision: own, updatedAt });
      if (this.verdicts.size > 2000) this.verdicts.delete(this.verdicts.keys().next().value!);
      return pr;
    }
    const node = this.inboxNodes.get(pr.number) ?? this.stackNodes.get(pr.number);
    if (node?.reviewDecision !== undefined) return { ...pr, review_decision: node.reviewDecision };
    const known = this.verdicts.get(pr.number);
    return known && known.updatedAt !== undefined && known.updatedAt === updatedAt ? { ...pr, review_decision: known.decision } : pr;
  }

  private memo = new Map<string, { at: number; value: Promise<unknown>; pending?: boolean }>();
  /** The newest state seen per PR, laid over reads that lag behind it (see writes.ts). */
  private writes = new Writes();
  /** Keys whose stale value was served while a refresh runs (one refresh at a time). */
  private refreshing = new Map<string, Promise<unknown>>();
  /** When each background refresh started (one past a minute has likely hung). */
  private refreshStarted = new Map<string, number>();
  /** The draft/ready change running per PR: the next one waits for it. */
  private draftChanges = new Map<number, Promise<unknown>>();
  /** Draft changes a page has stopped waiting for (and read past the cache once). */
  private draftWaitedOut = new WeakSet<Promise<unknown>>();
  /** When a key's last background refresh failed: no retry for a while (quota, outage). */
  private refreshFailed = new Map<string, number>();

  constructor(
    private readonly pile: PileInstance,
    private readonly github: GitHubInstance | null,
    /** Where GitHub responses are cached between runs (.git/pile/review-cache.json). */
    options: { cacheFile?: string; graphql?: boolean } = {},
  ) {
    if (options.graphql === false || process.env.PILE_REVIEW_REST === "1") this.graphqlOffUntil = Infinity;
    this.octokit = github?.client.api ?? null;
    this.repo = github ? { owner: github.client.repoOwner, repo: github.client.repoName } : null;
    if (this.octokit) enableEtagCache(this.octokit, options.cacheFile);
    // (The lock wait blocks the server: briefly, then the note change answers busy.)
    pile.notes.lockWaitMs = NOTES_LOCK_WAIT_MS;
  }

  /** Who you are: from the inbox query when GraphQL is in use, otherwise REST. */
  private viewer(): Promise<{ login: string; avatar_url: string } | null> {
    if (!this.octokit) return Promise.resolve(null);
    if (this.graphqlViewer) return Promise.resolve(this.graphqlViewer);
    if (this.graphql()) return this.listOpenPRs().then(() => this.graphqlViewer ?? this.restViewer());
    return this.restViewer();
  }

  private restViewer() {
    this.viewerPromise ??= this.octokit!.users
      .getAuthenticated()
      .then(({ data }) => ({ login: data.login, avatar_url: data.avatar_url }))
      .catch(() => null);
    return this.viewerPromise;
  }

  /** Open PRs, shared by the inbox and stack lookups for a few seconds. */
  private listOpenPRs(): Promise<ListedPR[]> {
    if (!this.octokit || !this.repo) return Promise.resolve([]);
    if (!this.openPRs || Date.now() - this.openPRs.at > OPEN_PRS_MS) {
      const rest = () => this.octokit!.paginate(this.octokit!.pulls.list, { ...this.repo!, state: "open", per_page: 100 });
      // One GraphQL query brings every open PR with its reviews, checks and size, so
      // inbox rows and stack entries need no further requests.
      const prs = this.graphql() && !this.searchUnreliable
        ? fetchInboxGraphQL(this.octokit, this.repo).then(
            ({ viewer, defaultBranch, nodes, requested, openInRepo }) => {
              if (nodes.length === 0 && openInRepo > 0) {
                // Nothing from search in a repo with open PRs: don't trust it.
                this.searchUnreliable = true;
                if (viewer) this.graphqlViewer = viewer as { login: string; avatar_url: string };
                return rest();
              }
              this.reviewRequested = requested;
              // Keep what the slow pass knew (sizes, checks) for PRs that haven't changed.
              this.inboxNodes = new Map(
                nodes.map((n) => {
                  const known = this.inboxNodes.get(n.number);
                  return [n.number, known?.updatedAt === n.updatedAt && known.headRefOid === n.headRefOid ? { ...n, additions: known.additions, deletions: known.deletions, commits: known.commits, mergeStateStatus: known.baseRefName === n.baseRefName ? known.mergeStateStatus : undefined } : n];
                }),
              );
              if (viewer) this.graphqlViewer = viewer as { login: string; avatar_url: string };
              return nodes.map((n) => listedFromNode(n, defaultBranch) as unknown as ListedPR);
            },
            (error) => {
              this.graphqlFailed(error);
              return rest();
            },
          )
        : rest();
      this.openPRs = { at: Date.now(), readAt: Date.now(), prs };
    }
    return this.openPRs.prs.then((prs) => this.writes.open(prs));
  }

  /** The slow pass: the same PRs with sizes and check counts. */
  private async fullInboxGraphQL(): Promise<ListedPR[]> {
    const version = this.inboxVersion;
    // (When it was asked: what it says may be from then.)
    const startedAt = Date.now();
    this.inboxIncomplete = false;
    try {
      const { viewer, defaultBranch, nodes, requested, openInRepo } = await fetchInboxGraphQL(this.octokit!, this.repo!, { full: true });
      if (nodes.length === 0 && openInRepo > 0) {
        this.searchUnreliable = true;
        throw new Error("GitHub search returned nothing for a repo with open pull requests");
      }
      this.reviewRequested = requested;
      if (viewer) this.graphqlViewer = viewer as { login: string; avatar_url: string };
      // A PR already known in a newer version (read since this query started) keeps it.
      this.inboxNodes = new Map(nodes.map((n) => {
        const known = this.inboxNodes.get(n.number);
        // (A newer quick read has no checks or sizes: those come from this one, when it's
        // of the same head commit.)
        if (!known || known.updatedAt <= n.updatedAt) return [n.number, n];
        const sameHead = known.headRefOid === n.headRefOid;
        // A push since: this pass has no checks for the new head; build again soon.
        // (Once per change: if the next pass still lags the push, the usual age decides.)
        if (!sameHead && this.inboxRebuiltFor.get(n.number) !== known.headRefOid) {
          this.inboxIncomplete = true;
          this.inboxRebuiltFor.set(n.number, known.headRefOid);
        }
        // (Auto-merge from this pass, whose time the inbox is dated by: updatedAt doesn't order it.)
        const kept = { ...known, autoMergeRequest: n.autoMergeRequest };
        return [n.number, sameHead ? { ...kept, additions: known.additions ?? n.additions, deletions: known.deletions ?? n.deletions, commits: n.commits ?? known.commits, mergeStateStatus: known.baseRefName === n.baseRefName ? (n.mergeStateStatus ?? known.mergeStateStatus) : undefined } : kept];
      }));
      const listed = nodes.map((n) => listedFromNode(this.inboxNodes.get(n.number) ?? n, defaultBranch) as unknown as ListedPR);
      // (Only open PRs' pushes matter: the rest are let go.)
      for (const number of this.inboxRebuiltFor.keys()) if (!this.inboxNodes.has(number)) this.inboxRebuiltFor.delete(number);
      // PR pages share this list (their stacks) instead of asking again, unless something
      // changed while it was read (then it's from before the change).
      if (version === this.inboxVersion) this.openPRs = { at: Date.now(), readAt: startedAt, prs: Promise.resolve(listed) };
      return this.writes.open(listed);
    } catch (error) {
      // An empty search only means the inbox comes from the PR list; GraphQL stays on.
      if (!this.searchUnreliable) this.graphqlFailed(error);
      throw error;
    }
  }

  /** Open PRs matching `text`, across the repo: how other people's PRs are found. */
  async search(text: string): Promise<InboxItem[]> {
    if (!this.octokit || !this.repo || text.trim().length < 2) return [];
    if (this.graphql()) {
      try {
        const asked = Date.now();
        const [nodes, viewer] = await Promise.all([searchPRsGraphQL(this.octokit, this.repo, text), this.viewer()]);
        const at = { asked, answered: Date.now() };
        // The search index trails changes most of all: merged PRs drop out, states are corrected.
        const byNumber = new Map(nodes.map((n) => [n.number, n]));
        return this.writes.open(nodes.map((n) => listedFromNode(n, "main") as unknown as ListedPR)).map((pr) => {
          const n = byNumber.get(pr.number)!;
          const { autoMerge: _, ...item } = this.basicPRItem(pr);
          const autoMerge = this.autoMerges.apply(pr.number, pr.auto_merge ? true : null, at, SEARCH_LAG_MS);
          return { ...item, ...(autoMerge ? { autoMerge: true } : {}), comments: n.totalCommentsCount ?? 0, reviewDecision: decisionFor(reviewsFromNode(n), this.withDecision(pr), viewer?.login ?? null) };
        });
      } catch (error) {
        this.graphqlFailed(error);
      }
    }
    const q = text.trim().toLowerCase();
    // (Auto-merge as of when the shared list was asked for, as in the inbox: it may be the
    // search-based one.)
    const listed = this.listOpenPRs();
    const asked = this.openPRs?.readAt ?? Date.now();
    const prs = await listed;
    const at = { asked, answered: Date.now() };
    return prs
      .filter((pr) => [pr.title, pr.head.ref, pr.user?.login ?? "", `#${pr.number}`].some((s) => s.toLowerCase().includes(q)))
      .slice(0, 25)
      .map((pr) => {
        const { autoMerge: _, ...item } = this.basicPRItem(pr);
        return this.autoMerges.apply(pr.number, pr.auto_merge ? true : null, at, SEARCH_LAG_MS) ? { ...item, autoMerge: true } : item;
      });
  }

  /**
   * Slugs of the teams you're on in this repo's organisation, so team review requests
   * count as yours. One request, kept for the session; none needed when GraphQL search
   * already says which PRs request you.
   */
  private viewerTeams(): Promise<Set<string>> {
    if (!this.octokit || !this.repo || (this.graphql() && !this.searchUnreliable)) return Promise.resolve(new Set());
    this.teamsPromise ??= this.octokit
      .paginate(this.octokit.teams.listForAuthenticatedUser, { per_page: 100 })
      .then((teams) => new Set(teams.filter((t) => t.organization.login.toLowerCase() === this.repo!.owner.toLowerCase()).map((t) => t.slug)))
      .catch(() => new Set<string>());
    return this.teamsPromise;
  }

  /** Whether reads go over GraphQL right now. */
  private graphql(): boolean {
    return Date.now() >= this.graphqlOffUntil;
  }

  /** GraphQL failed (blocked in a sandbox, its own rate limit, an outage): REST for a while. */
  private graphqlFailed(error: unknown): void {
    this.graphqlOffReason = error instanceof Error ? error.message : String(error);
    // (Blocked stays blocked while GraphQL is off: a later timeout through the same proxy
    // doesn't make it merely failing.)
    this.graphqlBlocked = isGraphQLUnavailable(error) || (!this.graphql() && this.graphqlBlocked);
    this.graphqlOffUntil = Date.now() + GRAPHQL_RETRY_MS;
    // (Their review verdicts are kept: REST reads have none, and they hold while a PR is unchanged.)
    for (const node of this.inboxNodes.values()) this.withDecision({ number: node.number, review_decision: node.reviewDecision ?? null, updated_at: node.updatedAt });
    this.inboxNodes.clear();
  }

  async session(initial: ItemRef | null): Promise<Session> {
    const [viewer, currentBranch] = await Promise.all([this.viewer(), this.pile.git.getCurrentBranch()]);
    return {
      repo: this.repo
        ? {
            owner: this.repo.owner,
            name: this.repo.repo,
            url: `https://github.com/${this.repo.owner}/${this.repo.repo}`,
          }
        : null,
      viewer: person(viewer),
      trunk: this.pile.stack.getTrunk(),
      currentBranch,
      github: !!this.octokit,
      initial,
    };
  }

  // ---------------------------------------------------------------------------
  // Inbox

  /**
   * Serves a recent result immediately (under a minute old) and refreshes it in the
   * background once it is older than `freshMs`. A failed read isn't cached; after a
   * failed background refresh the old value stands for RETRY_FAILED_MS before retrying.
   */
  private cached<T>(key: string, freshMs: number, load: () => Promise<T>, staleMs = 60_000): Promise<T> {
    const hit = this.memo.get(key);
    const age = hit ? Date.now() - hit.at : Infinity;
    // Fresh, or stale with its refresh on the way (or failed moments ago): the value we have.
    const failedAt = this.refreshFailed.get(key);
    if (failedAt !== undefined && Date.now() - failedAt >= RETRY_FAILED_MS) this.refreshFailed.delete(key);
    // (A background refresh on its way past a minute has likely hung: another may start.)
    const started = this.refreshStarted.get(key);
    if (started !== undefined && Date.now() - started >= PENDING_SHARE_MS) {
      this.refreshing.delete(key);
      this.refreshStarted.delete(key);
    }
    const waiting = this.refreshing.has(key) || this.refreshFailed.has(key);
    // (A read still on its way counts as fresh: one read at a time.)
    // A read on its way is shared (rather than starting another), for up to a minute: one
    // that takes longer has likely hung, and is replaced.
    const hung = !!hit?.pending && age >= Math.min(staleMs, PENDING_SHARE_MS);
    if (hit && !hung && (hit.pending || age < freshMs || (waiting && age < staleMs))) return hit.value as Promise<T>;
    const next = load();
    const entry: { at: number; value: Promise<unknown>; pending?: boolean } = { at: Date.now(), value: next, pending: true };
    // Its age counts from when it was read, not when reading started (a slow read is fresh).
    next.then(
      () => {
        entry.at = Date.now();
        entry.pending = false;
        this.refreshFailed.delete(key);
      },
      () => {
        entry.pending = false;
        if (this.memo.get(key) === entry) this.forget(key);
      },
    );
    // (A hung read isn't stale-but-recent: it's replaced by a blocking read below.)
    if (hit && !hit.pending && age < staleMs) {
      // Stale but recent: answer now, swap in the new value when it lands, unless the
      // entry was invalidated meanwhile (a review was just posted, say): then this
      // result predates the change and must not replace the fresh one. Callers can
      // tell the answer is being refreshed (`refreshing`), and ask again shortly.
      this.refreshing.set(key, next);
      this.refreshStarted.set(key, Date.now());
      next
        .then(
          // (Only the latest refresh: one let go as hung may still land, later and older.)
          () => this.memo.get(key) === hit && this.refreshing.get(key) === next && this.memo.set(key, entry),
          // (Unless the key was forgotten meanwhile: its new entry has nothing to do with it.)
          () => this.refreshing.get(key) === next && this.refreshFailed.set(key, Date.now()),
        )
        .finally(() => {
          if (this.refreshing.get(key) !== next) return;
          this.refreshing.delete(key);
          this.refreshStarted.delete(key);
        });
      return hit.value as Promise<T>;
    }
    // A blocking read: any refresh of the old entry no longer matters.
    this.refreshing.delete(key);
    this.refreshStarted.delete(key);
    this.memo.set(key, entry);
    return next;
  }

  /** Drops a cached read, and with it any note that it's being refreshed. */
  private forget(key: string): void {
    this.memo.delete(key);
    this.refreshing.delete(key);
    this.refreshFailed.delete(key);
  }

  /**
   * A page asked for past the cache (a manual refresh, a page re-read after a change,
   * a poll while checks run): read it again with its stack, the open-PR list and the
   * stack lookups included (two small queries), but not the inbox: it isn't a change.
   */
  reread(ref: ItemRef): void {
    this.forget(ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`);
    // Its stack's entries (checks running below it, say) are read again too. (Lookups
    // are keyed by the other members, not the page: all of them go, one small query each.)
    for (const key of [...this.memo.keys()]) if (key.startsWith("prs/")) this.forget(key);
    if (ref.kind === "pr") {
      this.recentReads.delete(`pr/${ref.number}`);
      this.recentReads.delete(`reviews/${ref.number}`);
    }
    // And the open-PR list it's built from (one quick query).
    this.openPRs = null;
  }

  /**
   * An explicit refresh: the PR list, stack lookups and stack members are read again
   * (pages and the inbox are re-read by the requests that follow).
   */
  refreshAll(): void {
    this.invalidate();
    this.inboxFailedAt = -Infinity;
    this.stackLinks.clear();
    this.stackExtras.clear();
    this.extrasReadAt.clear();
    for (const key of [...this.memo.keys()]) if (key.startsWith("prs/") || key.startsWith("native-stack/") || key.startsWith("required/") || key === "repo-auto-merge") this.forget(key);
  }

  /** Forget cached reads, e.g. after a comment or review changes them. */
  invalidate(ref?: ItemRef): void {
    if (ref) this.forget(ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`);
    if (ref?.kind === "pr") {
      this.recentReads.delete(`pr/${ref.number}`);
      this.recentReads.delete(`reviews/${ref.number}`);
      this.enriched.delete(ref.number);
      for (const key of this.namedChecks.keys()) if (key.startsWith(`${ref.number}:`)) this.namedChecks.delete(key);
    }
    // The full inbox is kept and served until its replacement is ready: dropping it
    // would fall back to the quick list, whose missing checks read as "Open".
    this.inboxVersion++;
    this.forget("inbox-fast");
    // Who's requested to review lives on the PR list, so that has to be read again too.
    this.openPRs = null;
  }

  private warming = false;
  /** Prepares every open PR's details in the background, a few at a time, so opening one is instant. */
  private warmDetails(inbox: Inbox): void {
    // Each warmed page costs a dozen requests: only the likeliest few, once per change,
    // and not at all when the hourly quota runs low.
    // Once, after the first full inbox: later pages are fetched when opened.
    if (this.warming || this.warmedOnce || this.lowOnQuota()) return;
    this.warmedOnce = true;
    const order = ["needs_review", "mine", "local"];
    const items = order
      .flatMap((id) => inbox.groups.find((g) => g.id === id)?.items ?? [])
      .filter((i) => !this.warmed.has(i.id))
      .slice(0, WARM_LIMIT);
    if (items.length === 0) return;
    this.warming = true;
    mapLimit(items, 3, (item) =>
      this.detail(item.ref)
        .then(() => this.warmed.set(item.id, `${item.updatedAt}`))
        .catch(() => undefined),
    ).finally(() => (this.warming = false));
  }

  /** Under 300 requests left this hour: stop extras and refresh rarely. */
  private lowOnQuota(): boolean {
    const quota = this.quota();
    return !!quota && quota.remaining < LOW_QUOTA;
  }

  /** The tighter of the two budgets: GraphQL points (when in use) and REST requests. */
  private quota(): { remaining: number; limit: number; resetAt: string | null } | null {
    const usage = this.usage();
    if (!usage) return null;
    const budgets = [
      usage.remaining != null ? { remaining: usage.remaining, limit: usage.limit ?? 5000, resetAt: usage.resetAt } : null,
      this.graphql() && usage.graphql.remaining != null ? { remaining: usage.graphql.remaining, limit: usage.graphql.limit ?? 5000, resetAt: usage.graphql.resetAt } : null,
    ].filter((b): b is NonNullable<typeof b> => !!b);
    return budgets.sort((a, b) => a.remaining / a.limit - b.remaining / b.limit)[0] ?? null;
  }

  /**
   * One GitHub read shared for a few seconds by everything that needs it (the inbox,
   * a PR page, the stacks it appears in), and by concurrent callers.
   */
  private recent<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.recentReads.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.recentReads.set(key, { at: Date.now(), value });
    value.catch(() => this.recentReads.get(key)?.value === value && this.recentReads.delete(key));
    return value;
  }
  private getPR(number: number) {
    return this.recent(`pr/${number}`, SHARED_READ_MS, () => this.octokit!.pulls.get({ ...this.repo!, pull_number: number }).then(({ data }) => data as FullPR));
  }
  private getReviews(number: number) {
    return this.recent(`reviews/${number}`, SHARED_READ_MS, () => fetchReviews(this.octokit!, this.repo!, number));
  }
  private readChecks(sha: string) {
    return this.recent(`checks/${sha}`, SHARED_READ_MS, () => readChecks(this.octokit!, this.repo!, sha));
  }
  /** The same, but only all of them (for judging required checks by name): else it throws. */
  private getNamedChecks(sha: string) {
    return this.readChecks(sha).then((r) => (r.complete ? r.checks : Promise.reject(new Error("Couldn't read every check"))));
  }

  /** Fetches the inbox and the first item's details ahead of the first page load. */
  async warm(initial: ItemRef | null): Promise<void> {
    const inbox = await this.inbox();
    const first = initial ?? inbox.groups.flatMap((g) => g.items)[0]?.ref;
    if (first) await this.detail(first);
  }

  /**
   * The inbox comes in two passes: the plain PR list answers fast (one request), and
   * the full version with checks, reviews and sizes is built in the background. Until
   * it is ready, responses carry `partial: true` so the client polls again shortly.
   * Once a full inbox exists it is always what's served; stale ones are rebuilt in
   * the background, and `fresh` waits for the rebuild.
   */
  async inbox({ fresh = false } = {}): Promise<Inbox> {
    const full = this.memo.get("inbox");
    if (!full) {
      // Asked for fresh: wait for the full one rather than answer with the quick list.
      if (fresh) {
        if (this.inboxRefresh && this.inboxRefreshFrom !== this.inboxVersion) await this.inboxRefresh;
        return this.current((await this.refreshInbox(true)) ?? (await this.cached("inbox-fast", 5_000, () => this.loadInbox(false))));
      }
      this.refreshInbox();
      return this.current(await this.cached("inbox-fast", 5_000, () => this.loadInbox(false)));
    }
    const stale = this.inboxIncomplete || this.inboxBuiltFrom !== this.inboxVersion || Date.now() - full.at > (this.lowOnQuota() ? INBOX_FRESH_LOW_QUOTA_MS : INBOX_FRESH_MS);
    if (fresh) {
      // A rebuild that started before the latest change has its old state: wait for the next.
      if (this.inboxRefresh && this.inboxRefreshFrom !== this.inboxVersion) await this.inboxRefresh;
      return this.current((await this.refreshInbox(true)) ?? ((await full.value) as Inbox));
    }
    if (stale) this.refreshInbox();
    const inbox = this.current((await full.value) as Inbox);
    return this.inboxRefresh && !this.lowOnQuota() ? { ...inbox, refreshing: true } : inbox;
  }

  /**
   * An inbox as things are now: rows of PRs merged or closed since it was built drop out,
   * and states are the newest known (see writes.ts). Cached inboxes are served through it.
   */
  private current(inbox: Inbox): Inbox {
    // (Auto-merge as read when this inbox was: see AutoMergeSeen.)
    const at = this.inboxReadAt.get(inbox) ?? { asked: 0, answered: 0 };
    const now = (item: InboxItem) => {
      if (item.ref.kind !== "pr" || item.state === "local") return item;
      const pr = this.writes.apply({ number: item.ref.number, state: item.state === "merged" || item.state === "closed" ? "closed" : "open", draft: item.state === "draft", merged_at: item.state === "merged" ? item.updatedAt : null, updated_at: item.updatedAt ?? undefined });
      const autoMerge = this.autoMerges.apply(item.ref.number, item.autoMerge ? true : null, at, SEARCH_LAG_MS);
      const { autoMerge: _, ...rest } = item;
      return { ...rest, state: prState(pr), ...(autoMerge ? { autoMerge: true } : {}) };
    };
    const groups = inbox.groups.map((g) => ({ ...g, items: g.items.map(now).filter((i) => i.state === "open" || i.state === "draft" || i.state === "local") }));
    // In a GitHub stack, a PR's auto-merge covers every PR below it (see stackAutoMerge):
    // those are on too. (Where the inbox has the PR holding it.)
    const on = new Set(groups.flatMap((g) => g.items.flatMap((i) => (i.ref.kind === "pr" && i.autoMerge ? [i.ref.number] : []))));
    const covered = (number: number) => {
      const line = this.nativeLines.get(number);
      return !!line && line.slice(line.indexOf(number) + 1).some((n) => on.has(n));
    };
    return {
      ...inbox,
      groups: groups.map((g) => ({ ...g, items: g.items.map((i) => (i.ref.kind === "pr" && !i.autoMerge && covered(i.ref.number) ? { ...i, autoMerge: true } : i)) })),
    };
  }

  /** When each inbox's PR list was read (the earliest it may be from). */
  private inboxReadAt = new WeakMap<Inbox, ReadTime>();
  /** Bumped by every change; a full inbox built from an older version is stale. */
  private inboxVersion = 0;
  private inboxBuiltFrom = -1;
  private inboxRefresh: Promise<Inbox | undefined> | null = null;
  private inboxRefreshFrom = -1;
  private inboxFailedAt = -Infinity;
  /** The last full inbox lacks some checks (a push came during it): rebuilt at the next ask. */
  private inboxIncomplete = false;
  /** The head each PR last had an extra rebuild for: one per push, however long search lags. */
  private inboxRebuiltFor = new Map<number, string>();
  private refreshInbox(asked = false): Promise<Inbox | undefined> {
    if (this.inboxRefresh) return this.inboxRefresh;
    // Failed moments ago (quota, outage): not again yet, unless someone asked for it.
    if (!asked && Date.now() - this.inboxFailedAt < RETRY_FAILED_MS) return Promise.resolve(undefined);
    const version = this.inboxVersion;
    this.inboxRefreshFrom = version;
    const next = this.loadInbox(true);
    this.inboxRefresh = next
      .then((inbox) => {
        this.memo.set("inbox", { at: Date.now(), value: next });
        this.inboxBuiltFrom = version;
        this.warmDetails(inbox);
        return inbox;
      })
      .catch(() => {
        this.inboxFailedAt = Date.now();
        return undefined;
      })
      .finally(() => {
        this.inboxRefresh = null;
        // Something changed while this was being built: build again.
        if (version !== this.inboxVersion) this.refreshInbox();
      });
    return this.inboxRefresh;
  }

  private async loadInbox(enrich: boolean): Promise<Inbox> {
    // When its PR list was read: now, or when the shared list was if that's used (it's kept
    // up to OPEN_PRS_MS). (See AutoMergeSeen: an inbox dated too early can't show a change.)
    let readAt = Date.now();
    const sharedList = () => {
      if (this.openPRs && Date.now() - this.openPRs.at <= OPEN_PRS_MS) readAt = Math.min(readAt, this.openPRs.readAt);
      return this.listOpenPRs();
    };
    // (Set again by the GraphQL full pass if it misses checks; no other pass can.)
    if (enrich) this.inboxIncomplete = false;
    // Over GraphQL the full inbox is the slower second pass (sizes and checks); the
    // quick one is the shared list of your PRs and review requests.
    // The full pass already has everything the quick list has, so it replaces it.
    // (Both lists come through the newest states known: see writes.ts.)
    const prsP = enrich && this.graphql() && !this.searchUnreliable ? this.fullInboxGraphQL().catch(sharedList) : sharedList();
    // (The trunk's rules are read alongside the list, not after it: a first inbox doesn't
    // wait on one read after the other. Usually pile's trunk is the default branch the
    // rows are judged by; when it isn't, this read is spare, and kept a few minutes.)
    if (enrich && this.octokit) void this.requiredRules(this.pile.stack.getTrunk());
    const [prs, refs, currentBranch] = await Promise.all([prsP, this.pile.git.getRefs(), this.pile.git.getCurrentBranch()]);
    // (A fallback to the PR list after the full pass failed is asked for later.)
    const answered = Date.now();
    const viewer = await this.viewer();
    const fromGraphQL = this.graphql() && this.inboxNodes.size + prs.length > 0 && prs.every((p) => this.inboxNodes.has(p.number));

    // Only PRs that are yours or wait on your review are enriched (checks, reviews,
    // size); everyone else's come from the list alone and only show up in search.
    const teams = await this.viewerTeams();
    // Waiting for you: requested from you, or from a team you're on.
    const requestedFromYou = (pr: ListedPR) =>
      !!viewer &&
      ((pr.requested_reviewers ?? []).some((u) => u?.login === viewer.login) ||
        this.reviewRequested.has(pr.number) ||
        (pr.requested_teams ?? []).some((t) => teams.has(t.slug)));
    const yours = (pr: ListedPR) => !!viewer && (pr.user?.login === viewer.login || requestedFromYou(pr));
    // Rows are judged by the rules of the branch their stack lands on, followed down
    // through the listed PRs (this repo's, not forks'): the default branch, or another
    // one (a release branch), as their pages are. A stack on a teammate's PR the inbox
    // doesn't list stops at that PR's branch, which usually requires nothing: then every
    // check counts, stricter than its page, never looser.
    const defaultBranch = prs[0]?.base.repo.default_branch ?? this.pile.stack.getTrunk();
    const byHead = new Map(prs.filter((p) => !fromFork(p)).map((p) => [p.head.ref, p]));
    const landsOn = (pr: ListedPR) => {
      let base = pr.base.ref;
      for (let hops = 0; base !== defaultBranch && byHead.has(base) && hops < 50; hops++) base = byHead.get(base)!.base.ref;
      return base;
    };
    const enriching = enrich || fromGraphQL;
    // (A few branches at most: each read is kept a few minutes. Past that, every check counts.)
    const landings = enriching && this.octokit
      ? [...new Set(prs.filter(yours).map(landsOn))].sort((a, b) => Number(b === defaultBranch) - Number(a === defaultBranch)).slice(0, MAX_LANDINGS)
      : [];
    const rulesByBranch = new Map(await Promise.all(landings.map(async (branch) => [branch, await this.requiredRules(branch)] as const)));
    const rulesFor = (pr: ListedPR) => rulesByBranch.get(landsOn(pr)) ?? null;
    const prItems =
      enrich || fromGraphQL
        ? await mapPRs(prs, async (pr) =>
            // A reused row keeps its old state: the state always comes from the PR as it is now.
            yours(pr) ? { ...(await this.inboxItem(pr, viewer?.login ?? null, refs, currentBranch, rulesFor(pr), landsOn(pr))), state: prState(pr) } : this.basicPRItem(pr),
          )
        : prs.map((pr) => this.basicPRItem(pr));
    const positions = chainPositions(prs.map((pr) => ({ head: pr.head.ref, base: pr.base.ref })));
    for (const item of prItems) {
      item.stack ??= positions.get(item.branch) ?? null;
    }
    // A PR off the trunk with auto-merge on may be in a GitHub stack, where it covers the
    // PRs below it (see current()): which stack, asked once a minute at most per PR.
    if (enriching && this.octokit) {
      await Promise.all(prs.filter((pr) => pr.auto_merge && pr.base.ref !== defaultBranch && !fromFork(pr)).map((pr) => this.nativeStackFor(pr.number).catch(() => null)));
    }

    // Tracked branches without an open PR are local work.
    const prBranches = new Set(prs.map((pr) => pr.head.ref));
    const localBranches = this.pile.stack
      .getAllTrackedBranches()
      .filter((branch) => refs.local.has(branch) && !prBranches.has(branch));
    const localItems = await Promise.all(localBranches.map((b) => this.localItem(b, refs, currentBranch)));

    const login = viewer?.login;
    const needsReview: InboxItem[] = [];
    const mine: InboxItem[] = [];
    const others: InboxItem[] = [];
    prs.forEach((pr, i) => {
      const item = prItems[i];
      const requested = requestedFromYou(pr);
      if (pr.user?.login === login) mine.push(item);
      else if (requested) needsReview.push(item);
      else others.push(item);
    });

    const groups: InboxGroup[] = [
      { id: "needs_review", title: "Needs your review", items: sortByStack(needsReview) },
      { id: "mine", title: "Your pull requests", items: sortByStack(mine) },
      { id: "local", title: "Local branches", items: sortByStack(localItems) },
      // Not shown in the inbox; searched when you look for something specific.
      { id: "others", title: "Other open pull requests", items: sortByStack(others), searchOnly: true },
    ];
    const inbox = { groups, fetchedAt: new Date().toISOString(), partial: !enrich && !!this.octokit, quota: this.quota() };
    this.inboxReadAt.set(inbox, { asked: readAt, answered });
    return inbox;
  }

  /** What the PR list alone tells us; checks, reviews and sizes come later. */
  private basicPRItem(pr: ListedPR): InboxItem {
    return {
      ref: { kind: "pr", number: pr.number },
      id: `pr-${pr.number}`,
      title: pr.title,
      branch: pr.head.ref,
      base: pr.base.ref,
      author: person(pr.user),
      state: prState(pr),
      updatedAt: pr.updated_at,
      additions: null,
      deletions: null,
      // (GitHub's verdict when one is known for the PR as it is; else whether anyone was asked.)
      reviewDecision: decisionFor([], this.withDecision(pr), null),
      checks: null,
      stack: null,
      local: null,
      url: pr.html_url,
      comments: 0,
      ...(pr.auto_merge ? { autoMerge: true } : {}),
    };
  }

  /**
   * A PR's inbox row. Unchanged PRs (same update time and head commit) are reused
   * without a request; while checks run, only the checks are read again.
   */
  private async inboxItem(
    pr: ListedPR,
    viewer: string | null,
    refs: Awaited<ReturnType<PileInstance["git"]["getRefs"]>>,
    currentBranch: string,
    rules: RequiredChecks | null = null,
    trunk: string = pr.base.repo.default_branch,
  ): Promise<InboxItem> {
    // (None required: every check counts, as on PR pages.)
    const required = rules?.size ? rules : null;
    // (Which rules it was judged by is part of it: a row judged without them is redone.)
    const version = `${pr.updated_at}/${pr.head.sha}/${(pr.requested_reviewers ?? []).map((u) => u?.login).join(",")}/${required ? rulesKey(required) : "-"}`;
    const node = this.inboxNodes.get(pr.number);
    if (node) {
      // Everything came with the inbox query.
      return this.stackedRow(pr, {
        ...this.basicPRItem(pr),
        additions: node.additions ?? null,
        deletions: node.deletions ?? null,
        comments: node.totalCommentsCount ?? 0,
        reviewDecision: decisionFor(reviewsFromNode(node), this.withDecision(pr), viewer),
        checks: await this.namedInboxChecks(pr, inboxChecks(checksFromNode(node), node, rules, trunk), required, trunk, node.mergeStateStatus),
        local: await localState(this.pile, pr.head.ref, refs, currentBranch),
      });
    }
    const known = this.enriched.get(pr.number);
    let item: InboxItem;
    let at = Date.now();
    // (Whether its checks read got everything: one that didn't is read again soon.)
    let incomplete = false;
    if (known?.version === version && (!known.pending || Date.now() - known.at < (known.recheckMs ?? PENDING_CHECKS_MS))) {
      incomplete = !!known.incomplete;
      // Unchanged; running checks are re-read at most once a minute here (the PR page
      // follows them live).
      item = { ...known.item, ...autoMergeFlag(pr), local: await localState(this.pile, pr.head.ref, refs, currentBranch) };
      at = known.at;
    } else if (known?.version === version) {
      const read = await this.readChecks(pr.head.sha);
      incomplete = !read.complete;
      const checks = unreadIf(!read.complete && rules?.size !== 0, summarizeChecks(read.checks, read.complete ? required : null, pr.base.ref === trunk));
      item = { ...known.item, ...autoMergeFlag(pr), checks, local: await localState(this.pile, pr.head.ref, refs, currentBranch) };
    } else {
      item = await this.prItem(pr, viewer, refs, currentBranch, required, trunk);
      incomplete = !(await this.readChecks(pr.head.sha)).complete; // (prItem's read, shared)
    }
    // (In a GitHub stack, required checks not reported are waited for: before the row is
    // kept, so it's re-read for them like any other.)
    item = await this.stackedRow(pr, item);
    // Running checks are re-read once a minute. A required check that hasn't reported
    // is too for a while after the PR last changed, then every few minutes: one queued a
    // long time still shows when it runs, and one GitHub keeps "expected" for good (a
    // renamed job) costs little.
    const running = item.checks?.state === "pending" || incomplete;
    const waiting = !!item.checks?.required?.waiting.length;
    const fresh = Date.now() - Date.parse(pr.updated_at) < AWAIT_REQUIRED_MS;
    // (An incomplete read (no access to check runs, say, which won't change) is retried
    // every few minutes, not every minute.)
    this.enriched.set(pr.number, { version, item, pending: running || waiting, recheckMs: (running && !incomplete) || (waiting && fresh) ? PENDING_CHECKS_MS : SLOW_RECHECK_MS, incomplete, at });
    return item;
  }

  /**
   * A row off the trunk whose required checks never reported (CI that runs only for PRs
   * into the trunk). In a GitHub stack, GitHub judges it by the trunk's rules where it
   * sits, so they're "Expected" and waited for, as on its page; otherwise they run once
   * it's moved onto the trunk (a warning). Only such rows ask whether they're in one.
   */
  private async stackedRow(pr: ListedPR, item: InboxItem): Promise<InboxItem> {
    const required = item.checks?.required;
    if (!required?.unreported?.length) return item;
    const native = await this.nativeStackFor(pr.number).catch(() => null);
    return native ? { ...item, checks: { ...item.checks!, required: asOnTrunk(required) } } : item;
  }

  /**
   * A row GitHub's merge state couldn't settle (BLOCKED, say: needs a review, or waits
   * for a required check), under known rules: its checks read by name, as on its page
   * (ETag-cached reads).
   */
  private async namedInboxChecks(pr: ListedPR, checks: ChecksSummary | null, required: RequiredChecks | null, trunk: string, mergeState?: string): Promise<ChecksSummary | null> {
    if (!checks || !required) return checks;
    // (Kept a minute per head commit and rules: not re-read on every inbox build.)
    const key = `${pr.number}:${pr.head.sha}:${rulesKey(required)}:${pr.base.ref === trunk}`;
    const keep = (summary: ChecksSummary, fromState = false) => {
      this.namedChecks.delete(key); // (re-inserted: the oldest go first)
      this.namedChecks.set(key, { at: Date.now(), summary, fromState });
      if (this.namedChecks.size > 500) this.namedChecks.delete(this.namedChecks.keys().next().value!);
      return summary;
    };
    // GitHub's merge state settled it (every required check passed). Its optional failures
    // are counted by run; read by name, as on its page, only where that can differ (two or
    // more failing). Kept too, so a build where it no longer says (a draft, say) doesn't take
    // a row back to a summary read while they ran.
    const settled = !!checks.required;
    const settle = (summary: ChecksSummary) => (checks.required && summary.required ? { ...checks, required: { ...checks.required, optionalFailing: summary.required.optionalFailing } } : summary);
    if (settled && checks.failed < 2) return keep(checks, true);
    // (Nothing failing or running isn't enough: a required check may not have started.)
    const kept = this.namedChecks.get(key);
    const fresh = !!kept && Date.now() - kept.at < PENDING_CHECKS_MS;
    // (What the merge state said stands while it says nothing: a draft, or not worked out.
    // Once it says blocked, a required check is waiting again, re-run say: read them.)
    const silent = !mergeState || mergeState === "DRAFT" || mergeState === "UNKNOWN";
    if (fresh && settled) return settle(kept!.summary);
    if (fresh && (!kept!.fromState || silent)) return kept!.summary;
    // (Passed, by the merge state, and now blocked: a read shared from moments ago may be
    // from before that. Rare: read anew.)
    if (fresh && kept!.fromState && !silent) this.recentReads.delete(`checks/${pr.head.sha}`);
    // (None reported yet is an answer too: the required ones are waited for.)
    // (A read that failed: GitHub's counts as they were, unjudged and not kept; unless the
    // merge state settled it, never "ready" while the rules may require some.)
    const named = await this.getNamedChecks(pr.head.sha).catch(() => null);
    if (!named) return settled ? checks : { ...checks, unread: true };
    const read = summarizeChecks(named, required, pr.base.ref === trunk);
    return settled ? keep(settle(read), true) : keep(read);
  }

  private async prItem(
    pr: ListedPR,
    viewer: string | null,
    refs: Awaited<ReturnType<PileInstance["git"]["getRefs"]>>,
    currentBranch: string,
    required: RequiredChecks | null,
    trunk: string,
  ): Promise<InboxItem> {
    const [full, reviews, read, local] = await Promise.all([
      this.getPR(pr.number),
      this.getReviews(pr.number),
      this.readChecks(pr.head.sha),
      localState(this.pile, pr.head.ref, refs, currentBranch),
    ]);
    return {
      ref: { kind: "pr", number: pr.number },
      id: `pr-${pr.number}`,
      title: pr.title,
      branch: pr.head.ref,
      base: pr.base.ref,
      author: person(pr.user),
      state: prState(pr),
      updatedAt: pr.updated_at,
      additions: full.additions,
      deletions: full.deletions,
      reviewDecision: decisionFor(reviews, this.withDecision(pr), viewer),
      // (Not every check read: unjudged, every check counting.)
      checks: unreadIf(!read.complete && !!required, summarizeChecks(read.checks, read.complete ? required : null, pr.base.ref === trunk)),
      stack: full.stack ? { index: full.stack.position, size: full.stack.size, nativeStack: full.stack.number } : null,
      local,
      url: pr.html_url,
      comments: full.comments + full.review_comments,
      ...(pr.auto_merge ? { autoMerge: true } : {}),
    };
  }

  private async localItem(
    branch: string,
    refs: Awaited<ReturnType<PileInstance["git"]["getRefs"]>>,
    currentBranch: string,
  ): Promise<InboxItem> {
    const parent = this.pile.state.getParent(branch) ?? this.pile.stack.getTrunk();
    const ancestry = this.pile.stack.getAncestry(branch);
    const [stat, commits, local] = await Promise.all([
      this.pile.git.run(["diff", "--shortstat", `${parent}...${branch}`]).catch(() => ""),
      this.pile.git.getCommitsBetween(parent, branch),
      localState(this.pile, branch, refs, currentBranch),
    ]);
    const additions = Number(stat.match(/(\d+) insertion/)?.[1] ?? 0);
    const deletions = Number(stat.match(/(\d+) deletion/)?.[1] ?? 0);
    const tree = this.localTree(branch);
    return {
      ref: { kind: "branch", name: branch },
      id: `branch-${branch}`,
      title: this.pile.state.getTitle(branch) ?? commits[0]?.message ?? branch,
      branch,
      base: parent,
      author: commits[0] ? { login: commits[0].author, avatarUrl: null } : null,
      state: "local",
      updatedAt: commits[0]?.date ?? null,
      additions,
      deletions,
      reviewDecision: null,
      checks: null,
      stack:
        tree.length > 1
          ? { index: ancestry.length, size: tree.length, nativeStack: null }
          : null,
      local,
      url: null,
      comments: 0,
    };
  }

  /** The tracked stack a local branch belongs to: from its bottom, every branch built on it. */
  private localTree(branch: string): string[] {
    const root = this.pile.stack.getAncestry(branch)[0] ?? branch;
    const tree: string[] = [];
    const queue = [root];
    while (queue.length) {
      const next = queue.shift()!;
      if (tree.includes(next)) continue;
      tree.push(next);
      queue.push(...this.pile.state.getChildren(next));
    }
    return tree;
  }

  // ---------------------------------------------------------------------------
  // Detail

  async detail(ref: ItemRef): Promise<Detail> {
    const key = ref.kind === "pr" ? `pr/${ref.number}` : `branch/${ref.name}`;
    // A draft/ready change to it on its way: answered once it's done, not from before it
    // (a page whose own answer was lost asks again at once).
    // (Not for long: a change that hangs doesn't hang the page.)
    const changing = ref.kind === "pr" ? this.draftChanges.get(ref.number) : undefined;
    if (changing) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([changing.then(() => true, () => true), new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), DRAFT_WAIT_MS)))]);
      clearTimeout(timer);
      // (Still on its way: read past the cache, which is from before it; once per change.)
      if (!done && !this.draftWaitedOut.has(changing)) {
        this.draftWaitedOut.add(changing);
        this.forget(key);
      }
    }
    let detail = await (ref.kind === "pr"
      ? this.cached(key, 15_000, () => this.prDetail(ref.number), 5 * 60_000)
      : this.cached(key, 3_000, () => this.branchDetail(ref.name)));
    // Auto-merge as the page read it, judged as it is now rather than when it was read
    // (our own change since, or a newer read: see AutoMergeSeen).
    const read = this.autoMergeReads.get(detail);
    if (ref.kind === "pr" && read !== undefined) detail = { ...detail, autoMerge: stackAutoMerge(detail.nativeStack ? detail.stack : null, this.autoMergeShown(ref.number, read, detail.merge?.method), detail.merge?.method) };
    // An older answer while a fresh one is read: the app asks again in a moment. (PR pages
    // only: a branch page is re-read every few seconds anyway. Not while quota is low.)
    return ref.kind === "pr" && this.refreshing.has(key) && !this.lowOnQuota() ? { ...detail, refreshing: true } : detail;
  }

  private async prDetail(number: number): Promise<Detail> {
    if (!this.octokit || !this.repo) {
      throw new ReviewError(400, "NO_GITHUB", "GitHub isn't configured", "Run `gh auth login` or set GITHUB_TOKEN.");
    }
    const octokit = this.octokit;
    const repo = this.repo;
    if (this.graphql()) {
      try {
        return await this.prDetailGraphQL(number);
      } catch (error) {
        if (error instanceof ReviewError) throw error;
        this.graphqlFailed(error);
      }
    }
    // (Asked for now, after any GraphQL attempt.)
    const readAt = Date.now();
    // Everything that doesn't need the head commit starts right away, in parallel.
    const prPromise = octokit.pulls
      .get({ ...repo, pull_number: number, mediaType: { format: "full" } })
      .then(({ data }) => data as FullPR)
      .catch((error) => {
        if ((error as { status?: number }).status === 404) {
          throw new ReviewError(404, "PR_NOT_FOUND", `Pull request #${number} doesn't exist`);
        }
        throw error;
      });
    const filesP = fetchFiles(octokit, repo, number);
    const reviewsP = this.getReviews(number);
    const inlineP = fetchInlineComments(octokit, repo, number);
    const partsP = fetchTimelineParts(octokit, repo, number);
    const contextP = Promise.all([this.viewer(), this.pile.git.getRefs(), this.pile.git.getCurrentBranch()]);
    for (const p of [filesP, reviewsP, inlineP, partsP, contextP]) p.catch(() => {});

    const pr = await prPromise;
    const [files, reviews, inline, read] = await Promise.all([filesP, reviewsP, inlineP, this.readChecks(pr.head.sha)]);
    return this.buildDetail(number, pr, { files, reviews, inline, checks: read.checks, checksComplete: read.complete, parts: partsP, context: contextP, readAt, checksDenied: read.denied });
  }

  /** A PR page from one GraphQL query plus the files (REST: GraphQL has no patches). */
  private async prDetailGraphQL(number: number): Promise<Detail> {
    const octokit = this.octokit!;
    const repo = this.repo!;
    const readAt = Date.now();
    // Files are the one REST read here. If REST's quota is used up, the page still
    // shows everything else, and says why the files are missing.
    let filesUnavailable: string | null = null;
    const filesP = fetchFiles(octokit, repo, number).catch((error) => {
      const { body } = ReviewService.errorBody(error);
      if (body.code !== "RATE_LIMITED") throw error;
      filesUnavailable = body.error;
      return [];
    });
    const contextP = Promise.all([this.viewer(), this.pile.git.getRefs(), this.pile.git.getCurrentBranch()]);
    filesP.catch(() => {});
    contextP.catch(() => {});
    const data = await fetchPRGraphQL(octokit, repo, number);
    if (!data) throw new ReviewError(404, "PR_NOT_FOUND", `Pull request #${number} doesn't exist`);
    const files = await filesP;
    // (Past the first hundred, a required one may be further on: all of them, over REST;
    // unless that read is incomplete: then the hundred GraphQL had, unjudged.)
    const rest = data.checksComplete ? null : await this.readChecks(data.pr.head.sha);
    const detail = await this.buildDetail(number, data.pr as unknown as FullPR, {
      files,
      reviews: data.reviews as unknown as Awaited<ReturnType<typeof fetchReviews>>,
      inline: data.inline,
      checks: !rest ? data.checks : rest.complete ? rest.checks : data.checks,
      checksComplete: !rest || rest.complete,
      checksDenied: !!rest?.denied,
      parts: Promise.resolve([data.comments, data.commits]) as unknown as ReturnType<typeof fetchTimelineParts>,
      context: contextP,
      readAt,
    });
    // (Set on the page itself, not a copy: the page is what its auto-merge read is kept with.)
    if (filesUnavailable) detail.filesUnavailable = filesUnavailable;
    return detail;
  }

  private async buildDetail(
    number: number,
    pr: FullPR,
    got: {
      files: Awaited<ReturnType<typeof fetchFiles>>;
      reviews: Awaited<ReturnType<typeof fetchReviews>>;
      inline: Awaited<ReturnType<typeof fetchInlineComments>>;
      checks: Awaited<ReturnType<typeof fetchChecks>>;
      /** False when not every check could be read: then every check counts, unjudged. */
      checksComplete: boolean;
      /** ...because GitHub refused the token (no Checks access): reading again won't help. */
      checksDenied?: boolean;
      parts: ReturnType<typeof fetchTimelineParts>;
      context: Promise<[Awaited<ReturnType<ReviewService["viewer"]>>, Awaited<ReturnType<PileInstance["git"]["getRefs"]>>, string]>;
      /** When the PR was asked for (see AutoMergeSeen). */
      readAt: number;
    },
  ): Promise<Detail> {
    // (When the reads below had all answered: the PR's own may be from any moment up to now.)
    const answered = Date.now();
    // The PR's own read can lag a draft/ready change for a moment: everything below
    // (state, merge blockers, what you can do) works from the newest state known.
    pr = this.writes.apply(pr);
    if (pr.node_id) this.nodeIds.set(number, pr.node_id);
    const { files, reviews, inline } = got;
    const [stack, [viewer, refs, currentBranch]] = await Promise.all([this.prStack(pr), got.context]);
    // Judged by the rules of the branch its stack lands on (usually the default branch).
    // (Not in its own stack's entries: the default branch, as its stack is judged; no stack
    // at all: its own base, a release branch say.)
    const landsOn = landing(stack, pr.head.ref, pr.base.repo.default_branch) ?? (stack.length ? pr.base.repo.default_branch : pr.base.ref);
    // (Not every check read: one missing would look "not reported"; every check counts.)
    // (Read once: none required (empty) and unknown (null) differ for unread checks below.)
    const rules = await this.requiredRules(landsOn);
    const required = got.checksComplete && rules?.size ? rules : null;
    // (In a GitHub stack, GitHub judges every PR by the rules of the branch the stack lands
    // on, where it sits: a required check its CI never ran is "Expected" there too.)
    const onTrunk = pr.base.ref === landsOn || !!pr.stack;
    const reported = required ? got.checks.map((c) => ({ ...c, required: isRequired(c, required) })) : got.checks;
    const checksSummary = unreadIf(!got.checksComplete && rules?.size !== 0, summarizeChecks(reported, required, onTrunk));
    // Required checks that haven't reported are listed too, as GitHub lists them: waited
    // for ("Expected"), or, off the trunk, to run once it's there.
    const expected = (names: string[] | undefined, state: CheckRun["state"], summary: string): CheckRun[] =>
      (names ?? []).map((name) => ({ name, state, summary, url: null, durationSeconds: null, jobId: null, required: true, expected: true }));
    const checks = [
      ...reported,
      ...expected(checksSummary.required?.waiting.filter((name) => !reported.some((c) => c.required && c.name === name)), "pending", "Expected: waiting for it to be reported"),
      ...expected(checksSummary.required?.unreported, "none", "Not run here: it runs once the PR is on the trunk"),
    ];
    const [timeline, local] = await Promise.all([
      fetchTimeline(got.parts, reviews, inline),
      localState(this.pile, pr.head.ref, refs, currentBranch),
    ]);
    const state = prState(pr);
    const open = state === "open" || state === "draft";
    const merge = open ? await this.mergeInfo(pr, reviews, checksSummary, stack, landsOn, !got.checksComplete && rules?.size !== 0 ? (got.checksDenied ? "denied" : "failed") : null) : null;
    const autoMergeRead = open ? { read: autoMergeOf(pr), at: { asked: got.readAt, answered } } : null;

    const built: Detail = {
      ref: { kind: "pr", number },
      title: pr.title,
      number,
      url: pr.html_url,
      state,
      author: person(pr.user),
      branch: pr.head.ref,
      base: pr.base.ref,
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
      bodyHtml: pr.body_html || null,
      body: pr.body ?? null,
      // Known once the stack is: prStack looks the native stack up.
      nativeStack: pr.stack?.number ?? null,
      additions: pr.additions,
      deletions: pr.deletions,
      stack,
      timeline,
      inlineComments: inline,
      checks,
      checksSummary,
      reviewers: reviewerStates(reviews, (pr.requested_reviewers ?? []) as Array<{ login: string; avatar_url?: string }>, (pr.requested_teams ?? []) as Array<{ slug: string; name: string }>, pr.user?.login),
      labels: (pr.labels ?? []).map((l) => ({ name: l.name ?? "", color: l.color ?? "888888" })),
      assignees: (pr.assignees ?? []).map((a) => person(a)!),
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      reviewDecision: decisionFor(reviews, this.withDecision(pr), viewer?.login ?? null),
      files,
      local,
      can: {
        review: !!viewer && viewer.login !== pr.user?.login && (state === "open" || state === "draft"),
        comment: !!viewer,
        merge: state === "open",
        // Only the author moves their own PR between draft and ready.
        draft: !!viewer && viewer.login === pr.user?.login && (state === "open" || state === "draft"),
        // GitHub says over GraphQL; over REST, assume only the author.
        edit: pr.viewer_can_update ?? (!!viewer && viewer.login === pr.user?.login),
      },
      merge,
      autoMerge: autoMergeRead ? stackAutoMerge(pr.stack ? stack : null, this.autoMergeShown(number, autoMergeRead, merge?.method), merge?.method) : null,
    };
    if (autoMergeRead) this.autoMergeReads.set(built, autoMergeRead);
    return built;
  }

  /**
   * The PR's stack, each open entry with its own checks and review state (requests
   * are ETag-cached, so refreshing a whole stack is cheap).
   */
  private async prStack(pr: FullPR): Promise<StackEntry[]> {
    const entries = await this.stackEntries(pr);
    if (entries.length === 0) return entries;
    const octokit = this.octokit!;
    const repo = this.repo!;
    // (When the shared list was asked for: its auto-merge may be from then. See AutoMergeSeen.)
    const listAsked = this.openPRs?.readAt ?? Date.now();
    const [open, viewer] = await Promise.all([this.listOpenPRs(), this.viewer()]);
    const listAnswered = Date.now();
    const fromList = new Set(open.map((p) => p.number));
    const byNumber = new Map([...this.stackExtras, ...open.map((p) => [p.number, p] as const)] as Array<[number, ListedPR | FullPR]>);
    byNumber.set(pr.number, pr);
    // A native stack lists its PRs by number; any outside the inbox (others' PRs, or ones
    // you've already reviewed) are fetched, so each entry's status is the same on every page.
    const inInbox = new Set([pr.number, ...open.map((p) => p.number)]);
    const missing = entries
      .flatMap((e) => (e.ref.kind === "pr" && (e.state === "open" || e.state === "draft") && !inInbox.has(e.ref.number) ? [e.ref.number] : []))
      .sort((a, b) => a - b);
    // (Stacks inferred from branches already brought theirs, with the neighbour lookup.)
    if (pr.stack && missing.length > 0) {
      for (const p of await this.openPRsByNumber(missing)) {
        byNumber.set(p.number, p);
        this.stackExtras.set(p.number, p);
      }
    }
    // The branch the stack lands on (usually the default one): its rules count.
    const trunk = landing(entries, pr.head.ref, pr.base.repo.default_branch) ?? pr.base.repo.default_branch;
    // (A GitHub stack, which stackEntries found: GitHub judges each PR as if on the trunk.)
    const native = !!pr.stack;
    // A stack merge lands every PR on the trunk, so each must meet the trunk's review
    // rule, even while GitHub judges the upper ones against their (unprotected) bases.
    const trunkReview = trunkNeedsReview([...byNumber.values()].map((p) => this.withDecision(p)), trunk);
    this.trunkReview.delete(pr.number); // (re-inserted: the oldest are dropped first)
    this.trunkReview.set(pr.number, trunkReview);
    if (this.trunkReview.size > 500) this.trunkReview.delete(this.trunkReview.keys().next().value!);
    const needsApproval = (p: ListedPR | FullPR, decision: InboxItem["reviewDecision"]) =>
      githubDecision(this.withDecision(p)) === "REVIEW_REQUIRED" || (trunkReview && p.base.ref !== trunk && decision !== "approved");
    // A stack merge lands every PR on the trunk, so each entry's checks are judged by the
    // trunk's required ones. Telling them apart needs check names, which the inbox's
    // counts don't have: those entries read their checks (ETag-cached) when any are required.
    const rulesRead = await this.requiredRules(trunk);
    const required = rulesRead?.size ? rulesRead : null;
    const entrySignals = (listed: ListedPR | FullPR, checks: ChecksSummary, changes: boolean, decision: InboxItem["reviewDecision"]): MergeSignals => ({
      draft: !!listed.draft,
      checks,
      changesRequested: changes,
      mergeable: null, // only known per PR; GitHub refuses at merge time if it can't
      mergeableState: null,
      reviewRequired: needsApproval(listed, decision),
    });
    const judged = await mapLimit(entries, 4, async (entry) => {
      const found = entry.ref.kind === "pr" ? byNumber.get(entry.ref.number) : undefined;
      const listed = found && this.writes.apply(found);
      // (Not found: perhaps a lookup has just shown it merged; the overlay knows.)
      if (!listed && entry.ref.kind === "pr") return { ...entry, state: prState(this.writes.apply({ number: entry.ref.number, state: entry.state === "merged" || entry.state === "closed" ? "closed" : "open", draft: entry.state === "draft", merged_at: entry.state === "merged" ? new Date().toISOString() : null })) };
      if (!listed || entry.state === "merged" || entry.state === "closed") return entry;
      // The state the blockers below are judged on (a timed read, through the overlay),
      // rather than an untimed stack listing's. Merged or closed: nothing to judge.
      entry = { ...entry, state: prState(listed) };
      if (entry.state === "merged" || entry.state === "closed") return entry;
      const node = this.inboxNodes.get(listed.number) ?? this.stackNodes.get(listed.number);
      if (node && !required?.size) {
        // From the inbox query: no requests.
        const reviews = reviewsFromNode(node);
        const summary = checksFromNode(node);
        const decision = decisionFor(reviews, this.withDecision(listed), viewer?.login ?? null);
        // The quick pass has no checks yet: leave them to the inbox rather than guess.
        if (!summary) return { ...entry, reviewDecision: decision };
        const signals = entrySignals(listed, summary, changesRequested(reviews), decision);
        return { ...entry, checks: summary, reviewDecision: decision, blockers: blockingReasons(signals).map((r) => r.message), warnings: mergeWarnings(signals) };
      }
      // (Reviews from the inbox query when it has the PR; read otherwise.)
      const [checks, reviews] = await Promise.all([
        this.readChecks(listed.head.sha).catch(() => null),
        node ? reviewsFromNode(node) : this.getReviews(listed.number).catch(() => null),
      ]);
      // (Not all read: the inbox query's counts if it has the PR, else what was read,
      // with every check counting: unjudged either way.)
      const onTrunk = listed.base.ref === trunk || native;
      const summary = !checks ? null : checks.complete ? summarizeChecks(checks.checks, required, onTrunk) : ((node && checksFromNode(node)) ?? summarizeChecks(checks.checks, null, onTrunk));
      const decision = reviews ? decisionFor(reviews as Parameters<typeof decisionFor>[0], this.withDecision(listed), viewer?.login ?? null) : entry.reviewDecision;
      const changes = !!reviews && changesRequested(reviews as Parameters<typeof changesRequested>[0]);
      const signals = entrySignals(listed, summary ?? { state: "pending", total: 0, passed: 0, failed: 0, pending: 0 }, changes, decision);
      // (Rules known but not every check read: whether its required ones ran can't be
      // told, and a stack merge that finds out halfway leaves the stack half merged.)
      // (Rules unknown too: a required check may be among those not read. None required: no.)
      // (A GitHub stack is merged at once, by GitHub: it can't stop halfway.)
      const unread = !!checks && !checks.complete && !native && rulesRead?.size !== 0 ? [unreadReason(checks.denied)] : [];
      return { ...entry, checks: summary, reviewDecision: decision, blockers: [...blockingReasons(signals).map((r) => r.message), ...unread], warnings: mergeWarnings(signals) };
    });
    if (!native) return judged;
    // In a GitHub stack, an entry's auto-merge covers every open entry below it (see
    // stackAutoMerge): each one's as read with the list it came from, as it is now. (This
    // PR's own is the page's.)
    return judged.map((entry) => {
      if (entry.ref.kind !== "pr" || entry.ref.number === pr.number || (entry.state !== "open" && entry.state !== "draft")) return entry;
      const listed = byNumber.get(entry.ref.number);
      if (!listed) return entry;
      const at = fromList.has(listed.number) ? { asked: listAsked, answered: listAnswered } : (this.extrasReadAt.get(listed.number) ?? { asked: 0, answered: 0 });
      return this.autoMerges.apply(listed.number, listed.auto_merge ? true : null, at, SEARCH_LAG_MS) ? { ...entry, autoMerge: true } : entry;
    });
  }

  /** Open PRs by number (cached for a minute): GraphQL with reviews and check counts, else REST. */
  private openPRsByNumber(numbers: number[]): Promise<ListedPR[]> {
    return this.cached(`prs/${numbers.join(",")}`, STACK_LINKS_MS, async () => {
      // (When they were asked for: their auto-merge may be from then. See AutoMergeSeen.)
      const asked = Date.now();
      const read = (prs: ListedPR[]) => {
        const at = { asked, answered: Date.now() };
        for (const p of prs) this.extrasReadAt.set(p.number, at);
        return prs;
      };
      if (this.graphql()) {
        const found = await prsByNumberGraphQL(this.octokit!, this.repo!, numbers).catch(() => null);
        if (found) {
          // Merged or closed ones teach the overlay (other reads may still say open), then drop out.
          return read(this.writes.open(
            found.nodes.map((n) => {
              this.stackNodes.set(n.number, n);
              return listedFromNode(n, found.defaultBranch ?? "main") as unknown as ListedPR;
            }),
          ));
        }
      }
      const prs = await Promise.all(numbers.map((n) => this.octokit!.pulls.get({ ...this.repo!, pull_number: n }).then((r) => r.data as unknown as ListedPR, () => null)));
      return read(this.writes.open(prs.filter((p): p is ListedPR => !!p)));
    });
  }

  /** What a branch's rules require, as read: none (empty), or null when unknown. */
  private requiredRules(trunk: string): Promise<RequiredChecks | null> {
    // (A read that failed moments ago isn't waited on again: unknown for now.)
    // (While reads fail, the rules last read stand: a blip doesn't flip every row to
    // "every check counts" and back. Never read: unknown.)
    const failed = this.rulesFailedAt.get(trunk);
    if (failed !== undefined && Date.now() - failed < RETRY_FAILED_MS) return Promise.resolve(this.lastRules.get(trunk) ?? null);
    // (A read that hangs isn't waited on: past a few seconds every check counts, and it's
    // tried again next time.)
    const read = () =>
      Promise.race([
        fetchRequiredChecks(this.octokit!, this.repo!.owner, this.repo!.repo, trunk),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("rules read timed out")), RULES_TIMEOUT_MS).unref?.()),
      ]);
    // (Kept up to an hour while re-read in the background: a re-read that's slow or
    // fails keeps the rules known, rather than counting every check for a moment.)
    return this.cached(`required/${trunk}`, 5 * 60_000, read, 60 * 60_000).then(
      (rules) => {
        this.lastRules.set(trunk, rules);
        return rules;
      },
      () => {
        this.rulesFailedAt.set(trunk, Date.now());
        return this.lastRules.get(trunk) ?? null;
      },
    );
  }

  /** A GitHub stack's PRs, bottom first, as just read: each of them is in it. */
  private learnLine(line: number[]): void {
    for (const n of line) {
      this.nativeLines.delete(n); // (re-inserted: the oldest go first)
      this.nativeLines.set(n, line);
    }
    while (this.nativeLines.size > 2000) this.nativeLines.delete(this.nativeLines.keys().next().value!);
  }

  /** The open native GitHub stack a PR is in, if any; null too where stacks aren't available. */
  private nativeStackFor(number: number): Promise<{ number: number; position: number; size: number } | null> {
    return this.cached(`native-stack/${number}`, STACK_LINKS_MS, async () => {
      const { data } = await this.octokit!.request("GET /repos/{owner}/{repo}/stacks", { ...this.repo!, pull_request: number }).catch(() => ({ data: [] }));
      const stack = (data as Array<{ number: number; open: boolean; pull_requests: Array<{ number: number }> }>).find((s) => s.open);
      if (!stack) {
        this.nativeLines.delete(number);
        return null;
      }
      this.learnLine(stack.pull_requests.map((p) => p.number));
      return { number: stack.number, position: stack.pull_requests.findIndex((p) => p.number === number) + 1, size: stack.pull_requests.length };
    });
  }

  private async stackEntries(pr: FullPR): Promise<StackEntry[]> {
    const octokit = this.octokit!;
    const repo = this.repo!;
    // Native GitHub stack: the stack itself is the source of truth. GraphQL doesn't say
    // whether a PR is in one, so ask (cached; a 304 costs nothing).
    if (!pr.stack && pr.state === "open") {
      const found = await this.nativeStackFor(pr.number);
      if (found) pr.stack = found;
    }
    if (pr.stack) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/stacks/{stack_number}", {
        ...repo,
        stack_number: pr.stack.number,
      });
      const entries = (data as { pull_requests: Array<{ number: number; title?: string; state: string; draft?: boolean; merged_at: string | null; head: { ref: string } }> }).pull_requests;
      this.learnLine(entries.map((e) => e.number));
      const open = await this.listOpenPRs();
      const titles = new Map(open.map((p) => [p.number, p.title]));
      // The bottom's own base (a release branch, say: its rules are the ones that apply);
      // the default branch when it isn't to be read.
      const bottom = entries[0]?.number === pr.number ? pr : open.find((p) => p.number === entries[0]?.number);
      const bottomBase = (entries[0] as { base?: { ref?: string } } | undefined)?.base?.ref ?? bottom?.base.ref ?? pr.base.repo.default_branch;
      // A native stack is a straight line: each PR is based on the one before it.
      return entries.map((e, i) => ({
        ref: { kind: "pr" as const, number: e.number },
        title: e.title ?? titles.get(e.number) ?? `#${e.number}`,
        branch: e.head.ref,
        base: i === 0 ? bottomBase : entries[i - 1].head.ref,
        state: prState(this.writes.apply(e)),
        reviewDecision: null,
        isCurrent: e.number === pr.number,
      }));
    }

    // Otherwise follow base -> head links between open PRs: down to the bottom of the
    // stack, then every PR built on it. Stacks can diverge, so this is a tree.
    const all = new Map<number, ListedPR | FullPR>((await this.listOpenPRs()).map((p) => [p.number, p]));
    all.set(pr.number, pr);
    const known = new Set(all.keys());
    let tree = stackTree(pr, [...all.values()]);
    // The inbox's searches only bring your PRs and your review requests; over GraphQL
    // ask GitHub for the rest of this stack (others' PRs above or below), level by level.
    if (this.graphql() && !this.searchUnreliable) {
      const trunk = pr.base.repo.default_branch;
      // What's built on each PR, and what the bottom one is built on. Each branch's
      // answer is kept for a minute, and the whole known stack is re-asked in one query.
      const keysOf = () => [...tree.map((p) => `c:${p.head.ref}`), ...(tree[0].base.ref !== trunk ? [`p:${tree[0].base.ref}`] : [])];
      const grow = () => {
        for (let added = true; added; ) {
          added = false;
          for (const key of keysOf()) {
            for (const p of this.stackLinks.get(key)?.prs ?? []) {
              if (all.has(p.number)) continue;
              all.set(p.number, p);
              added = true;
            }
          }
          if (added) tree = stackTree(pr, [...all.values()]);
        }
      };
      for (let round = 0; round < 8; round++) {
        grow();
        const stale = keysOf().filter((k) => !(Date.now() - (this.stackLinks.get(k)?.at ?? -Infinity) < STACK_LINKS_MS)).slice(0, 30);
        if (stale.length === 0) break;
        const heads = stale.filter((k) => k.startsWith("c:")).map((k) => k.slice(2));
        const bases = stale.filter((k) => k.startsWith("p:")).map((k) => k.slice(2));
        const found = await stackNeighboursGraphQL(this.octokit!, this.repo!, { heads, bases }).catch(() => null);
        if (!found) break;
        const at = Date.now();
        const listed = (nodes: InboxNode[]) =>
          nodes.map((n) => {
            this.stackNodes.set(n.number, n);
            return listedFromNode(n, found.defaultBranch ?? trunk) as unknown as ListedPR;
          });
        for (const [head, nodes] of found.children) this.stackLinks.set(`c:${head}`, { at, prs: listed(nodes) });
        for (const [base, nodes] of found.parents) this.stackLinks.set(`p:${base}`, { at, prs: listed(nodes) });
      }
      // Start again from fresh answers, so PRs that left the stack since are dropped.
      for (const n of [...all.keys()]) if (!known.has(n)) all.delete(n);
      tree = stackTree(pr, [...all.values()]);
      grow();
      // Stack entries look PRs up by number: remember the ones found here.
      for (const p of tree) if (p.number !== pr.number && !this.inboxNodes.has(p.number)) this.stackExtras.set(p.number, p as ListedPR);
    }
    if (tree.length < 2) return [];
    return tree.map((read) => {
      // State and time from the same (newest known) read.
      const p = this.writes.apply(read);
      return {
        ref: { kind: "pr" as const, number: p.number },
        title: p.title,
        branch: p.head.ref,
        base: p.base.ref,
        state: prState(p),
        reviewDecision: null,
        isCurrent: p.number === pr.number,
      };
    });
  }

  private async branchDetail(branch: string): Promise<Detail> {
    if (!(await this.pile.git.branchExists(branch))) {
      throw new ReviewError(404, "BRANCH_NOT_FOUND", `Branch ${branch} doesn't exist locally`);
    }
    const trunk = this.pile.stack.getTrunk();
    const parent = this.pile.state.getParent(branch) ?? trunk;
    const [mergeBase, headSha, refs, currentBranch] = await Promise.all([
      this.pile.git.getMergeBase(parent, branch),
      this.pile.git.getCommitHash(branch),
      this.pile.git.getRefs(),
      this.pile.git.getCurrentBranch(),
    ]);
    const base = mergeBase ?? parent;
    const [files, timeline, local] = await Promise.all([
      localFiles(this.pile, base, branch),
      localCommits(this.pile, base, branch),
      localState(this.pile, branch, refs, currentBranch),
    ]);
    const chain = this.localTree(branch);
    const stack: StackEntry[] =
      chain.length > 1
        ? chain.map((name) => ({
            ref: { kind: "branch" as const, name },
            title: this.pile.state.getTitle(name) ?? name,
            branch: name,
            base: this.pile.state.getParent(name) ?? trunk,
            state: "local" as const,
            reviewDecision: null,
            isCurrent: name === branch,
          }))
        : [];
    const stats = diffStats(files);
    const last = timeline[timeline.length - 1];

    return {
      ref: { kind: "branch", name: branch },
      title: this.pile.state.getTitle(branch) ?? timeline[0]?.message?.split("\n")[0] ?? branch,
      number: null,
      url: null,
      state: "local",
      author: timeline[0]?.author ?? null,
      branch,
      base: parent,
      headSha,
      baseSha: base,
      createdAt: timeline[0]?.createdAt ?? null,
      updatedAt: last?.createdAt ?? null,
      bodyHtml: null,
      body: null,
      nativeStack: null,
      additions: stats.additions,
      deletions: stats.deletions,
      stack,
      timeline,
      inlineComments: [],
      checks: [],
      checksSummary: null,
      reviewers: [],
      labels: [],
      assignees: [],
      mergeable: null,
      mergeableState: null,
      reviewDecision: null,
      files,
      local,
      can: { review: false, comment: false, merge: false, draft: false, edit: false },
      merge: null,
      autoMerge: null,
    };
  }

  // ---------------------------------------------------------------------------
  // Files and actions

  /** Merge bases asked for highlighting, by commit pair (one per page, not per file). */
  private mergeBases = new Map<string, Promise<string | null>>();
  private mergeBaseOf(a: string, b: string): Promise<string | null> {
    const key = `${a}..${b}`;
    let base = this.mergeBases.get(key);
    if (!base) {
      base = this.pile.git.getMergeBase(a, b).catch(() => null);
      // (Commits only: a branch name moves. Not found isn't kept: they may be fetched.)
      if ([a, b].every((r) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(r))) {
        this.mergeBases.set(key, base);
        void base.then((found) => !found && this.mergeBases.get(key) === base && this.mergeBases.delete(key));
      }
      if (this.mergeBases.size > 200) this.mergeBases.delete(this.mergeBases.keys().next().value!);
    }
    return base;
  }

  /** A file's blob at a commit; null if it isn't there locally (or is a directory, a submodule). */
  private async blobAt(ref: string, path: string): Promise<string | null> {
    // (The entry in its directory's listing, named exactly so: a revision ("ref:dir"), not a
    // pathspec, so neither a name starting with ":" nor the GIT_*_PATHSPECS settings of the
    // user's shell change what's read; and "dir/" or "." match no entry. No sizes (-l): in a
    // partial clone that would fetch every file in the directory.)
    const slash = path.lastIndexOf("/");
    const listing = await this.pile.git.run(["ls-tree", "-z", `${ref}:${path.slice(0, Math.max(0, slash))}`]).catch(() => "");
    const name = path.slice(slash + 1);
    const entry = listing.split("\0").find((e) => e.slice(e.indexOf("\t") + 1) === name);
    const [, type, blob] = (entry ?? "").split("\t")[0].split(/\s+/);
    return type === "blob" && blob ? blob : null;
  }

  /**
   * A file at a commit, for expanding diff context: local git first, then GitHub. For
   * highlighting (`forHighlight`), only from the local repo (no
   * GitHub reads: it's optional) and only up to `maxBytes`; `mergeBaseWith` reads it
   * where the diff was taken from (the merge base with that head), not the base's tip.
   */
  async file(ref: string, path: string, forHighlight?: { maxBytes: number; mergeBaseWith?: string }): Promise<FileContent> {
    if (forHighlight) {
      // (No merge base, the head not fetched yet say: not the base's tip instead, which
      // the diff wasn't taken from. Asked again later.)
      const at = forHighlight.mergeBaseWith ? await this.mergeBaseOf(ref, forHighlight.mergeBaseWith) : ref;
      if (!at) throw new ReviewError(404, "FILE_NOT_FOUND", `No merge base of ${ref} and ${forHighlight.mergeBaseWith} here`);
      // (Its blob too: the page checks it's the one the diff is of, file.sha.)
      const blob = await this.blobAt(at, path);
      const size = blob ? Number(await this.pile.git.run(["cat-file", "-s", blob]).catch(() => NaN)) : NaN;
      if (!blob || !Number.isFinite(size)) throw new ReviewError(404, "FILE_NOT_FOUND", `${path} isn't available locally at ${at}`);
      if (size > forHighlight.maxBytes) throw new ReviewError(413, "FILE_TOO_LARGE", `${path} is too large to highlight whole`);
      // (Empty: no lines; just a newline: one blank line, though git's output is "" for both.)
      return { path, ref: at, blob, lines: size === 0 ? [] : (await this.pile.git.run(["cat-file", "blob", blob])).replace(/\r$/, "").split("\n") };
    }
    // With its blob: the page checks it's the diff's, file.sha. (The blob first, then its
    // content: one commit for both, even for a branch name. Not readable here after all, too
    // large say: GitHub, as for a commit that isn't local.)
    const local = await this.blobAt(ref, path);
    const text = local && (await this.pile.git.run(["cat-file", "blob", local]).catch(() => null));
    if (local && text !== null) return { path, ref, lines: linesOf(text, true), blob: local };
    // (There locally but not a file: a directory, a submodule.)
    const type = local ? "blob" : await this.pile.git.run(["cat-file", "-t", `${ref}:${path}`]).catch(() => "");
    if (type === "tree" || type === "commit") throw new ReviewError(404, "FILE_NOT_FOUND", `${path} isn't a file at ${ref}`);
    if (!this.octokit || !this.repo) throw new ReviewError(404, "FILE_NOT_FOUND", `${path} isn't available at ${ref}`);
    // (The "object" form: with its sha whatever its size; its content up to GitHub's 1 MB
    // for that, raw beyond. Not there, or not a file: 404. Another failure, a rate limit
    // say: raw, without the sha.)
    const { data } = await this.octokit.repos.getContent({ ...this.repo, path, ref, mediaType: { format: "object" } }).catch((error: { status?: number }) => {
      if (error.status === 404) throw new ReviewError(404, "FILE_NOT_FOUND", `${path} isn't available at ${ref}`);
      return { data: null };
    });
    // (A symlink comes back as its target, another path: not the file the diff is of.)
    if (data && (Array.isArray(data) || data.type !== "file" || data.path !== path)) throw new ReviewError(404, "FILE_NOT_FOUND", `${path} isn't a file at ${ref}`);
    const sha = data?.sha;
    if (data && !Array.isArray(data) && data.type === "file" && "encoding" in data && data.encoding === "base64") {
      return { path, ref, lines: linesOf(Buffer.from(data.content, "base64").toString("utf8"), false), blob: sha };
    }
    const raw = await this.octokit.repos.getContent({ ...this.repo, path, ref, mediaType: { format: "raw" } });
    return { path, ref, lines: linesOf(String(raw.data), false), ...(sha && { blob: sha }) };
  }

  async comment(number: number, body: string, attachments: string[] = []): Promise<void> {
    this.requireGitHub();
    if (!body.trim() && attachments.length === 0) throw new ReviewError(400, "EMPTY_COMMENT", "Write something before commenting");
    if (attachments.length > 0) await this.withAttachments(["pr", "comment", String(number)], body, attachments);
    else await this.octokit!.issues.createComment({ ...this.repo!, issue_number: number, body });
    this.invalidate({ kind: "pr", number });
  }

  async review(number: number, request: ReviewRequest): Promise<void> {
    this.requireGitHub();
    if (request.event !== "APPROVE" && !request.body?.trim() && !request.comments?.length) {
      throw new ReviewError(400, "EMPTY_REVIEW", "Add a comment to request changes or comment");
    }
    try {
      await this.octokit!.pulls.createReview({
        ...this.repo!,
        pull_number: number,
        event: request.event,
        body: request.body,
        comments: request.comments,
      });
      this.invalidate({ kind: "pr", number });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 422) {
        throw new ReviewError(422, "REVIEW_REJECTED", (error as Error).message.replace(/ - https:.*$/, ""));
      }
      throw error;
    }
  }

  /** What merging this PR alone, or its stack up to it, would take. */
  private async mergeInfo(pr: FullPR, reviews: Awaited<ReturnType<typeof fetchReviews>>, checks: ChecksSummary, stack: StackEntry[], trunk: string, unread: "failed" | "denied" | null = null): Promise<MergeInfo> {
    const signals: MergeSignals = {
      draft: !!pr.draft,
      checks,
      changesRequested: changesRequested(reviews),
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      reviewRequired:
        githubDecision(this.withDecision(pr)) === "REVIEW_REQUIRED" ||
        // Merged with the stack it lands on the trunk, under the trunk's rule.
        (!!this.trunkReview.get(pr.number) && pr.base.ref !== trunk && decisionFor(reviews, this.withDecision(pr), null) !== "approved"),
    };
    const own = blockingReasons(signals).map((r) => r.message);
    const ownWarnings = mergeWarnings(signals);
    // Open PRs this one is built on, bottom first (never a sibling branch).
    const below = ancestors(stack).filter((e) => e.state === "open" || e.state === "draft");
    // Merged one by one (not a GitHub stack), each PR above is moved onto the trunk and
    // merged at once: GitHub refuses it while required checks it never ran are expected.
    const unrun = (name: string, unreported: string[] | undefined) => (unreported?.length ? [`${name}: ${notRunReason(unreported)}`] : []);
    const notRun = pr.stack ? [] : [...below.flatMap((e) => unrun(entryName(e), e.checks?.required?.unreported)), ...unrun(`#${pr.number}`, checks.required?.unreported)];
    return {
      method: this.pile.state.getConfig()?.mergeMethod ?? "squash",
      // (Merged on its own only into the default branch: never into a feature branch left
      // behind, whatever rules its checks were judged by.)
      single: { possible: pr.base.ref === pr.base.repo.default_branch, blockers: own, warnings: ownWarnings },
      auto: await this.autoMergeOption(pr, trunk, below, [...below.flatMap((e) => e.blockers ?? []), ...own]),
      stack:
        below.length > 0
          ? {
              count: below.length + 1,
              // (This PR's checks not all read, the rules known: as for the PRs below, whether its
              // required ones ran can't be told, and GitHub refusing it would stop the merge
              // with those below already merged. On its own, GitHub's merge state covers it.)
              blockers: [
                ...below.flatMap((e) => (e.blockers ?? []).map((b) => `${entryName(e)}: ${b}`)),
                ...own.map((b) => `#${pr.number}: ${b}`),
                ...notRun,
                ...(unread && !pr.stack ? [`#${pr.number}: ${unreadReason(unread === "denied")}`] : []),
              ],
              warnings: [...below.flatMap((e) => (e.warnings ?? []).map((w) => `${entryName(e)}: ${w}`)), ...ownWarnings.map((w) => `#${pr.number}: ${w}`)],
            }
          : null,
    };
  }

  /**
   * Whether "merge when ready" can be offered. GitHub refuses it for a PR that can be
   * merged right now (nothing to wait for), and judges that by its own merge state, not
   * by pile's blockers: a clean, unstable or has-hooks PR is refused whatever else we think.
   * Blocked, behind, conflicting (it waits for the conflicts to be resolved) or not worked
   * out yet: offered. Over GraphQL, GitHub also says whether it would take it from this
   * viewer, which settles the rest (permissions, say).
   */
  private async autoMergeOption(pr: FullPR, trunk: string, below: StackEntry[], stackBlockers: string[]): Promise<MergeInfo["auto"]> {
    if (pr.draft) return { possible: false, reason: "PR is still a draft" };
    // In a GitHub stack, GitHub merges this PR together with every open one below it, into
    // the branch the stack lands on: it takes auto-merge only for all of them at once.
    const stack = pr.stack ? [...below.map((e) => (e.ref as { number: number }).number), pr.number] : null;
    // Only into the trunk: another base may be the leftover branch of a PR already merged,
    // and GitHub would merge into that dead branch. (A GitHub stack's PRs land where it does.)
    const into = stack ? trunk : pr.base.ref;
    if (into !== pr.base.repo.default_branch) return { possible: false, reason: stack ? `The stack lands on ${into}, not ${pr.base.repo.default_branch}` : `Based on ${pr.base.ref}, not ${pr.base.repo.default_branch}` };
    const state = pr.mergeable_state;
    // (In a stack, this PR's own state says nothing of those below: GitHub refuses only when
    // every one of them can be merged now.)
    const now = state === "clean" || state === "unstable" || state === "has_hooks";
    if (now && (!stack || stack.length === 1)) return { possible: false, reason: "It can be merged now" };
    if (now && stackBlockers.length === 0) return { possible: false, reason: "The stack can be merged now" };
    if (!(await this.autoMergeAllowed(pr))) return { possible: false, reason: AUTO_MERGE_OFF, explain: true };
    // Turning it on is a GraphQL mutation: not where GraphQL is blocked. (One that failed
    // for a moment may well work: it's offered, and says why if it doesn't.)
    if ((!this.graphql() && this.graphqlBlocked) || Date.now() < this.autoMergeBlockedUntil) return { possible: false, reason: "Merge when ready needs GitHub's GraphQL API, which is blocked here", explain: true };
    // GitHub's own word, except where its no isn't a refusal: while it's already on (the read
    // may be from before our own cancel), while it's still working out the merge state, or
    // on a read from before the PR was marked ready (still a draft to GitHub).
    if (!pr.auto_merge && state !== "unknown" && state !== "draft" && pr.viewer_can_enable_auto_merge === false) return { possible: false, reason: "GitHub won't turn on merge when ready for this PR right now", explain: true };
    return stack ? { possible: true, stack } : { possible: true };
  }

  /** The repository's "Allow auto-merge" setting (GraphQL gives it with the PR; REST asks once and keeps it). */
  private async autoMergeAllowed(pr: FullPR): Promise<boolean> {
    const known = (pr.base.repo as { allow_auto_merge?: boolean | null } | null)?.allow_auto_merge;
    if (typeof known === "boolean") return known;
    // Unknown (REST shows it only to some tokens): offer it, GitHub refuses clearly if not allowed.
    const setting = await this.cached("repo-auto-merge", 5 * 60_000, async () => (await this.octokit!.repos.get({ ...this.repo! })).data.allow_auto_merge).catch(() => undefined);
    return setting !== false;
  }

  /** Auto-merge as it is now, over reads that may lag (see writes.ts). Inbox rows only say whether it's on. */
  private autoMerges = new AutoMergeSeen<AutoMerge>();
  /** Auto-merge as each PR page (of an open PR) was read, and when: kept with the page itself, judged when served. */
  private autoMergeReads = new WeakMap<Detail, { read: AutoMerge | null; at: ReadTime }>();

  /** A page's auto-merge read, as it is now. (On, as an inbox read had it: how isn't known.) */
  private autoMergeShown(number: number, { read, at }: { read: AutoMerge | null; at: ReadTime }, method: AutoMerge["method"] | undefined): AutoMerge | null {
    const now = this.autoMerges.apply(number, read, at);
    return now === true ? { method: method ?? "squash", enabledBy: null, enabledAt: null } : now;
  }
  /** GraphQL's mutations take a PR's node id; every PR read has it. */
  private nodeIds = new Map<number, string>();

  /**
   * Turns "merge when ready" on or off for a PR; says how it stands, as GitHub's own answer,
   * and which PRs that changed (in a GitHub stack, every one the request covers).
   */
  async setAutoMerge(number: number, enabled: boolean): Promise<{ autoMerge: AutoMerge | null; prs: number[] }> {
    this.requireGitHub();
    // One read, to know it's offered now (and the PR's node id).
    this.invalidate({ kind: "pr", number });
    const detail = await this.detail({ kind: "pr", number });
    if (!detail.merge) throw new ReviewError(400, "NOT_OPEN", `#${number} isn't open`);
    // In a GitHub stack, a request from a PR above already covers this one: GitHub would leave
    // it as it is, and answer that this PR has none.
    if (enabled && detail.autoMerge?.heldBy) {
      throw new ReviewError(409, "AUTO_MERGE_ON", `Already on: #${detail.autoMerge.heldBy} merges the stack up to it, this PR included, once all are ready`);
    }
    if (enabled && !detail.merge.auto.possible) {
      throw new ReviewError(409, "AUTO_MERGE_UNAVAILABLE", detail.merge.auto.reason ?? "Auto-merge isn't possible for this PR");
    }
    const nodeId = this.nodeIds.get(number) ?? (await this.getPR(number)).node_id;
    // A GitHub stack's PRs take it only for the stack (see enableAutoMerge): turned on, for
    // this PR and every open one below it; turned off, the request covering this PR, from
    // whichever PR holds it.
    const native = detail.nativeStack !== null;
    const holder = detail.autoMerge?.heldBy ?? number;
    // (The PRs it covers: when on, the one holding it among them.)
    const covered = enabled ? (detail.merge.auto.stack ?? [number]) : (detail.autoMerge?.stack ?? [number]);
    let request;
    try {
      request = enabled ? await enableAutoMerge(this.octokit!, nodeId, detail.merge.method, { stack: native }) : await disableAutoMerge(this.octokit!, nodeId, { stack: native });
    } catch (error) {
      // GitHub knew better than our read (it can be merged now, say): the page reads it anew.
      // Our own earlier change stands over lagging reads, unless the refusal says otherwise:
      // "can't disable" means it's on (turning off what's off isn't refused), so an earlier
      // cancel of ours is out of date (someone turned it on again).
      const code = error instanceof PileGitHubError ? error.code : null;
      if (code === "CANT_DISABLE") this.autoMerges.ours(holder, true);
      // The mutation found GraphQL blocked (REST-only reads never tried it): stop offering it
      // for a while, without touching how pages are read.
      if (code === "GRAPHQL_UNAVAILABLE") this.autoMergeBlockedUntil = Date.now() + GRAPHQL_RETRY_MS;
      this.invalidate({ kind: "pr", number });
      throw cleanGitHubError(error);
    }
    const autoMerge = request && enabled ? request : null;
    this.autoMerges.ours(number, autoMerge);
    // In a stack, the request is the stack's: turned on here, it moved here from any PR
    // below that held it; turned off, it's gone from the PR that held it.
    for (const n of covered) if (n !== number) this.autoMerges.ours(n, null);
    // The next read of the page and inbox is made anew (and corrected by the above), and of
    // every page of the stack it covers.
    for (const n of new Set([number, ...covered])) this.invalidate({ kind: "pr", number: n });
    return { autoMerge: autoMerge && native ? { ...autoMerge, stack: covered } : autoMerge, prs: native ? covered : [number] };
  }

  /**
   * Merges this PR, or every open PR from the bottom of its stack up to it, by GitHub's
   * rules (only required checks block; `pile merge` still counts every check): nothing
   * blocked is merged, PRs above are moved onto
   * the merged PR's base, and branches pile tracks locally are cleaned up.
   */
  async merge(number: number, request: MergeRequest): Promise<MergeResult> {
    this.requireGitHub();
    this.invalidate({ kind: "pr", number });
    this.openPRs = null;
    const detail = await this.detail({ kind: "pr", number });
    const info = detail.merge;
    if (!info) throw new ReviewError(400, "NOT_OPEN", `#${number} isn't open`);
    const plan = request.stack ? info.stack : info.single.possible ? { count: 1, blockers: info.single.blockers } : null;
    if (!plan) {
      throw new ReviewError(400, "NOT_ON_TRUNK", `#${number} is based on ${detail.base}`, "Merge the stack up to it instead, or merge the PRs below first.");
    }
    if (plan.blockers.length > 0) throw new ReviewError(409, "MERGE_BLOCKED", plan.blockers.join("; "));

    const github = this.github!;
    const current = detail.stack.find((e) => e.isCurrent);
    const chain = request.stack && current
      ? [...ancestors(detail.stack), current].filter((e) => e.ref.kind === "pr" && (e.state === "open" || e.state === "draft"))
      : [{ ref: detail.ref, branch: detail.branch }];
    const numbers = chain.map((e) => (e.ref as { number: number }).number);
    const trunk = this.pile.stack.getTrunk();
    const tracked = (branch: string) => !!this.pile.state.getBranchRelationship(branch);

    try {
      const { data: full } = await this.octokit!.pulls.get({ ...this.repo!, pull_number: number });
      const native = (full as FullPR).stack;
      if (native) {
        // One atomic merge of everything below and including this PR.
        const result = await github.prs.mergeAsyncAndWait(number, info.method, { sha: detail.headSha });
        if (result.status === "enqueued") return { merged: [], queued: true };
        // GitHub says merged: every PR up to this one is (a read right after can still lag).
        // Not finished yet: what a read shows merged is.
        if (result.status === "merged") for (const n of numbers) this.writes.merged(n);
        // (A read that fails after a merge GitHub confirmed doesn't undo it.)
        const found = (await github.prs.getMergedInStack(native.number).catch(() => [])).map((m) => m.number);
        const merged = new Set(result.status === "merged" ? [...numbers, ...found] : found);
        for (const n of numbers) if (merged.has(n)) this.writes.merged(n);
        for (const [i, entry] of chain.entries()) if (merged.has(numbers[i]) && tracked(entry.branch)) await cleanupMergedBranch(this.pile, github, entry.branch, trunk, false);
        if (result.status !== "merged" && !merged.has(number)) {
          const done = numbers.filter((n) => merged.has(n));
          throw new Error(`GitHub hasn't finished the merge yet${done.length ? ` (${done.map((n) => `#${n}`).join(", ")} merged)` : ""}: refresh in a moment.`);
        }
        return { merged: numbers.filter((n) => merged.has(n)), queued: false };
      }

      const merged: number[] = [];
      for (const [i, entry] of chain.entries()) {
        const n = numbers[i];
        const { data: pr } = await this.octokit!.pulls.get({ ...this.repo!, pull_number: n });
        // A merge queue may take it instead (or GitHub not finish yet): that's not merged
        // (yet), nor are those above.
        const outcome = await github.prs.merge(n, info.method);
        if (outcome === "enqueued") return { merged, queued: true };
        if (outcome === "pending") {
          const before = merged.length ? ` (${merged.map((m) => `#${m}`).join(", ")} merged)` : "";
          throw new Error(`GitHub hasn't finished merging #${n} yet${before}: refresh in a moment.`);
        }
        merged.push(n);
        this.writes.merged(n);
        // PRs that were based on the merged branch move onto its base.
        const children = (await this.octokit!.paginate(this.octokit!.pulls.list, { ...this.repo!, state: "open", base: entry.branch, per_page: 100 })) as ListedPR[];
        await Promise.all(children.map((child) => github.prs.update({ number: child.number, base: pr.base.ref })));
        if (tracked(entry.branch)) await cleanupMergedBranch(this.pile, github, entry.branch, trunk, false);
      }
      return { merged, queued: false };
    } catch (error) {
      throw cleanGitHubError(error);
    } finally {
      this.openPRs = null;
      this.stackLinks.clear();
      // Everything read may have changed. The full inbox stays until its rebuild (the
      // version bump below) is ready: without it the quick list would read "Open".
      for (const key of [...this.memo.keys()]) if (key !== "inbox") this.forget(key);
      this.inboxVersion++;
    }
  }

  // ---------------------------------------------------------------------------
  // Drafts: a PR's title, description and files, prepared before it exists (.pile/drafts)

  private draftStore: DraftStore | null = null;

  /** The draft's store, once `branch` is known to be a local branch (the folder name comes from it). */
  private async drafts(branch: string): Promise<DraftStore> {
    if (!branch || !(await this.pile.git.branchExists(branch))) throw new ReviewError(404, "BRANCH_NOT_FOUND", `Branch ${branch || "(none)"} doesn't exist locally`);
    // (.pile sits at the repository root, where the notes are.)
    return (this.draftStore ??= new DraftStore(dirname(this.pile.notes.dir)));
  }

  async draft(branch: string): Promise<Draft> {
    // (The one saves are checked against: while \`pile submit\` has it moved aside, that one.)
    return (await this.drafts(branch)).current(branch);
  }

  async saveDraft(branch: string, change: { title?: unknown; body?: unknown; base?: unknown; id?: unknown }): Promise<Draft> {
    return (await this.drafts(branch)).save(branch, { title: change.title, body: change.body, base: change.base, id: change.id });
  }

  async addDraftAsset(branch: string, fileName: string, req: import("node:http").IncomingMessage): Promise<DraftAsset> {
    const store = await this.drafts(branch).catch((error) => {
      req.resume();
      throw error;
    });
    return store.addAsset(branch, fileName, req);
  }

  async removeDraftAsset(branch: string, name: string): Promise<Draft> {
    const store = await this.drafts(branch);
    store.removeAsset(branch, name);
    return store.get(branch);
  }

  /** The path of one of the draft's files, for the server to send. */
  async draftAssetPath(branch: string, name: string): Promise<string> {
    return (await this.drafts(branch)).assetPath(branch, name);
  }

  // ---------------------------------------------------------------------------
  // Notes for the agent (.pile/notes.json, read with `pile notes`)

  notes(branch: string | null): AgentNote[] {
    return this.pile.notes.list(branch ? { branch } : {});
  }

  /** Saves a note with the code around its line, as the reviewer saw it. */
  async addNote(request: NewNoteRequest): Promise<AgentNote> {
    const detail = await this.detail(request.ref);
    let code: string[] = [];
    let codeStart: number | null = null;
    let oldPath: string | undefined;
    if (request.path && request.line) {
      // The old side reads the file where the diff was taken from: the merge base, not
      // the base's tip, which may have moved on since. A renamed file, under its old name.
      const left = request.side === "LEFT";
      const ref = left ? await this.diffBase(detail) : detail.headSha;
      const file = detail.files.find((f) => f.path === request.path);
      // (A copy's source is still there under its name: only a rename moves it.)
      oldPath = left && file?.status === "renamed" ? (file.previousPath ?? undefined) : undefined;
      const path = oldPath ?? request.path;
      const lines = ref ? await this.file(ref, path).then((f) => f.lines).catch(() => [] as string[]) : [];
      if (lines.length) {
        codeStart = Math.max(1, request.line - 2);
        code = lines.slice(codeStart - 1, Math.min(lines.length, request.line + 2));
      }
    }
    try {
      return this.pile.notes.add({
        branch: detail.branch,
        pr: detail.number,
        path: request.path ?? null,
        line: request.line ?? null,
        side: request.path ? (request.side ?? "RIGHT") : null,
        ...(oldPath && oldPath !== request.path && { oldPath }),
        commit: detail.headSha,
        code,
        codeStart,
        body: request.body,
      });
    } catch (error) {
      throw noteError(error, "EMPTY_NOTE");
    }
  }

  /**
   * The commit a PR's diff starts from: the merge base of its head and base, here or
   * (head not fetched) as GitHub's compare reports it, a read. A local branch's
   * `baseSha` is that already. null when neither knows: no snippet beats a wrong one.
   */
  private async diffBase(detail: Detail): Promise<string | null> {
    if (detail.number === null) return detail.baseSha;
    const local = await this.mergeBaseOf(detail.headSha, detail.baseSha);
    if (local || !this.octokit || !this.repo) return local;
    try {
      const { data } = await this.octokit.repos.compareCommitsWithBasehead({ ...this.repo, basehead: `${detail.baseSha}...${detail.headSha}`, per_page: 1 });
      return data.merge_base_commit?.sha ?? null;
    } catch {
      return null;
    }
  }

  updateNote(id: string, change: { done?: boolean; body?: string }): AgentNote {
    // An edit can't empty a note out, same as adding one.
    if (change.body !== undefined && typeof change.body !== "string") throw new ReviewError(400, "BAD_REQUEST", "A note's text must be a string");
    const body = change.body?.trim();
    if (change.body !== undefined && !body) throw new ReviewError(400, "EMPTY_NOTE", "A note needs some text");
    try {
      // (A new text reopens the note; the same text again changes nothing.)
      return this.pile.notes.update(id, { ...(body && { body }), ...(change.done !== undefined && { done: !!change.done }) }, { byReviewer: true });
    } catch (error) {
      throw noteError(error);
    }
  }

  /** The reviewer answers the agent; replying to a finished note reopens it. */
  replyToNote(id: string, body: string): AgentNote {
    try {
      return this.pile.notes.reply(id, "reviewer", body);
    } catch (error) {
      throw noteError(error, "EMPTY_REPLY");
    }
  }

  removeNote(id: string): void {
    try {
      this.pile.notes.remove(id);
    } catch (error) {
      throw noteError(error);
    }
  }

  /** GitHub requests made so far and what's left of the hourly rate limit. */
  usage() {
    const usage = this.octokit ? apiUsage(this.octokit) : undefined;
    if (!usage) return null;
    // How the inbox is being read, for working out why something looks off.
    const mode = !this.graphql() ? "rest" : this.searchUnreliable ? "graphql, inbox from the PR list (search returned nothing)" : "graphql";
    return { ...usage, mode, graphqlOffReason: this.graphql() ? null : this.graphqlOffReason };
  }

  /** People and labels a PR can be given; cached for a few minutes. */
  options(): Promise<RepoOptions> {
    this.requireGitHub();
    return this.cached("options", 5 * 60_000, async () => {
      const [people, labels] = await Promise.all([
        this.octokit!.paginate(this.octokit!.issues.listAssignees, { ...this.repo!, per_page: 100 }).catch(() => []),
        this.octokit!.paginate(this.octokit!.issues.listLabelsForRepo, { ...this.repo!, per_page: 100 }).catch(() => []),
      ]);
      return {
        people: people.map((p) => person(p)!).sort((a, b) => a.login.localeCompare(b.login)),
        labels: labels.map((l) => ({ name: l.name, color: l.color ?? "888888", description: l.description ?? null })),
      };
    });
  }

  /** Keeps an uploaded image or video until the description or comment using it is saved. */
  addAttachment(fileName: string, req: import("node:http").IncomingMessage): Promise<Attachment> {
    this.requireGitHub();
    return (this.attachmentStore ??= new AttachmentStore()).save(fileName, req);
  }

  /** Runs `gh` with the body and its attachments (GitHub has no API for uploads). */
  private async withAttachments(command: string[], body: string, ids: string[]): Promise<void> {
    const files = (this.attachmentStore ??= new AttachmentStore()).get(ids);
    const url = await ghWithAttachments({ repo: `${this.repo!.owner}/${this.repo!.repo}`, command, body, files });
    // Videos: gh leaves a link; GitHub plays only a bare URL. Fix the saved body up.
    const labels = videoLabels(body, files.filter((f) => f.kind === "video").map((f) => f.name));
    if (labels.length === 0) return;
    const repo = this.repo!;
    if (command[1] === "comment") {
      const id = Number(url.match(/issuecomment-(\d+)/)?.[1]);
      if (!id) return;
      const { data } = await this.octokit!.issues.getComment({ ...repo, comment_id: id });
      const fixed = videosAsPlayers(data.body ?? "", labels);
      if (fixed !== data.body) await this.octokit!.issues.updateComment({ ...repo, comment_id: id, body: fixed });
    } else {
      const number = Number(command[2]);
      const { data } = await this.octokit!.pulls.get({ ...repo, pull_number: number });
      const fixed = videosAsPlayers(data.body ?? "", labels);
      if (fixed !== data.body) await this.octokit!.pulls.update({ ...repo, pull_number: number, body: fixed });
    }
  }

  /** Changes reviewers, assignees, labels, draft state, title or description, then returns the fresh PR. */
  async update(number: number, change: PRUpdate): Promise<Detail> {
    this.requireGitHub();
    const repo = this.repo!;
    const api = this.octokit!;
    const tasks: Array<Promise<unknown>> = [];
    const { reviewers, assignees, labels, draft, body, title, attachments } = change;
    // A description with images or videos goes through gh, which uploads them.
    const viaGh = body !== undefined && !!attachments?.length;
    if (viaGh) tasks.push(this.withAttachments(["pr", "edit", String(number)], body, attachments));
    if (reviewers?.add?.length) tasks.push(api.pulls.requestReviewers({ ...repo, pull_number: number, reviewers: reviewers.add }));
    if (reviewers?.remove?.length) tasks.push(api.pulls.removeRequestedReviewers({ ...repo, pull_number: number, reviewers: reviewers.remove }));
    if (assignees?.add?.length) tasks.push(api.issues.addAssignees({ ...repo, issue_number: number, assignees: assignees.add }));
    if (assignees?.remove?.length) tasks.push(api.issues.removeAssignees({ ...repo, issue_number: number, assignees: assignees.remove }));
    // Setting labels creates any that don't exist yet.
    if (labels) tasks.push(api.issues.setLabels({ ...repo, issue_number: number, labels }));
    if ((body !== undefined && !viaGh) || title !== undefined) tasks.push(api.pulls.update({ ...repo, pull_number: number, body: viaGh ? undefined : body, title }));
    // GitHub's answer to the mutation itself: a read right after it can still say the old state.
    if (draft !== undefined) {
      // One PR's draft changes run in order, so the last answer is the last change
      // (GitHub's times are to the second: two quick toggles can't be told apart).
      const before = this.draftChanges.get(number) ?? Promise.resolve();
      const change = before
        .catch(() => {})
        .then(() => (draft ? this.github!.prs.convertToDraft(number) : this.github!.prs.markReadyForReview(number)))
        .then((r) => {
          // Recorded as soon as GitHub answers, in the order the changes ran.
          this.writes.draft(number, r.draft, r.updatedAt);
          // Pages from before it go now: one asked for meanwhile waits for this (see detail),
          // not for the rest of the edit.
          this.changed(number);
          // A draft can't merge by itself: GitHub turns auto-merge off.
          if (r.draft) this.autoMerges.ours(number, null);
        });
      this.draftChanges.set(number, change);
      change.finally(() => this.draftChanges.get(number) === change && this.draftChanges.delete(number)).catch(() => {});
      tasks.push(change);
    }
    // Every change is let finish: a draft/ready change that went through is recorded
    // even when another part of the same edit (say, a label) was refused.
    const failed = (await Promise.allSettled(tasks)).find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (labels) this.forget("options");
    // Every page whose stack shows this PR has its old state (noted above, against
    // GitHub's time, as reads lag the change): forget them.
    // (A draft change has let every page showing it go already, but the rest of the same
    // edit, a title say, may have come later.)
    if (draft !== undefined && tasks.length > 1) this.changed(number);
    else this.invalidate({ kind: "pr", number });
    if (failed) throw cleanGitHubError(failed.reason);
    return this.detail({ kind: "pr", number });
  }

  /** A change to one PR that other pages show too (stack entries): forget every PR page. Rare. */
  private changed(number: number): void {
    this.invalidate({ kind: "pr", number });
    for (const key of [...this.memo.keys()]) {
      if (key.startsWith("pr/") || key.startsWith("prs/") || key.startsWith("branch/")) this.forget(key);
    }
  }

  /** Re-runs one GitHub Actions job, or every failed job on the PR's head commit. */
  async rerun(number: number, request: RerunRequest): Promise<Detail> {
    this.requireGitHub();
    const repo = this.repo!;
    const api = this.octokit!;
    try {
      if (request.jobId) {
        await api.actions.reRunJobForWorkflowRun({ ...repo, job_id: request.jobId });
      } else {
        const { data: pr } = await api.pulls.get({ ...repo, pull_number: number });
        const failed = (await fetchChecks(api, repo, pr.head.sha)).filter((c) => c.state === "failure" && c.url);
        const runs = new Set(failed.map((c) => c.url!.match(/\/actions\/runs\/(\d+)/)?.[1]).filter((id): id is string => !!id));
        if (runs.size === 0) throw new ReviewError(400, "NOTHING_TO_RERUN", "There are no failed GitHub Actions checks to re-run");
        await Promise.all([...runs].map((id) => api.actions.reRunWorkflowFailedJobs({ ...repo, run_id: Number(id) })));
      }
    } catch (error) {
      throw cleanGitHubError(error);
    }
    this.invalidate({ kind: "pr", number });
    return this.detail({ kind: "pr", number });
  }

  private requireGitHub(): void {
    if (!this.octokit || !this.repo) {
      throw new ReviewError(400, "NO_GITHUB", "GitHub isn't configured", "Run `gh auth login` or set GITHUB_TOKEN.");
    }
  }

  static errorBody(error: unknown): { status: number; body: { error: string; code: string; hint?: string } } {
    if (error instanceof ReviewError) {
      return { status: error.status, body: { error: error.message, code: error.code, hint: error.hint } };
    }
    if (error instanceof PileGitHubError) {
      return { status: 400, body: { error: error.message, code: error.code, hint: error.hint } };
    }
    const status = (error as { status?: number }).status;
    const headers = (error as { response?: { headers?: Record<string, string> } }).response?.headers;
    if ((status === 403 || status === 429) && (headers?.["x-ratelimit-remaining"] === "0" || /rate limit/i.test(String((error as Error).message)))) {
      const reset = Number(headers?.["x-ratelimit-reset"]);
      const at = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
      return {
        status: 429,
        body: {
          error: at ? `GitHub's API limit for your account is used up until ${at}` : "GitHub's API limit for your account is used up for now",
          code: "RATE_LIMITED",
          hint: "Everything signed in as you shares 5,000 requests an hour. pile shows what it already has until then.",
        },
      };
    }
    return {
      status: status && status >= 400 && status < 600 ? status : 500,
      body: { error: error instanceof Error ? error.message : String(error), code: status ? `GITHUB_${status}` : "ERROR" },
    };
  }
}

/**
 * What the PR needs from review, the same for the inbox and the PR page: for
 * someone else's PR the viewer's own latest verdict, otherwise the overall state.
 */
function decisionFor(
  reviews: Array<{ user: { login: string } | null; state: string; submitted_at?: string | null }>,
  pr: { user: { login: string } | null; requested_reviewers?: unknown[] | null; requested_teams?: unknown[] | null },
  viewer: string | null,
): InboxItem["reviewDecision"] {
  const requested = (pr.requested_reviewers?.length ?? 0) + (pr.requested_teams?.length ?? 0);
  const mine = viewer ? latestReviews(reviews).get(viewer) : undefined;
  if (mine && pr.user?.login !== viewer) return reviewStateOf(mine.state);
  const ours = reviewDecision(reviews, requested);
  // GitHub's own verdict (over GraphQL) wins: approved even while others are still asked.
  const github = githubDecision(pr);
  if (github === "APPROVED") return "approved";
  if (github === "CHANGES_REQUESTED") return "changes_requested";
  if (github === "REVIEW_REQUIRED" && ours === "approved") return "review_required";
  return ours;
}

const githubDecision = (pr: object) => (pr as { review_decision?: string | null }).review_decision;

/**
 * Whether the trunk's rules want an approving review: GitHub gives a review decision
 * only where one is required, so any open PR into the trunk with one says so. Unknown
 * (REST, or no PR into the trunk) counts as no.
 */
function trunkNeedsReview(prs: object[], trunk: string): boolean {
  return prs.some((p) => (p as { base?: { ref: string } }).base?.ref === trunk && githubDecision(p) != null);
}

/** The stack around `pr`: its bottom, then every PR built on it, breadth first. */
function stackTree<T extends { number: number; head: { ref: string }; base: { ref: string } }>(pr: T, all: T[]): T[] {
  const byHead = new Map(all.map((p) => [p.head.ref, p]));
  let root = pr;
  const seen = new Set<string>([pr.head.ref]);
  while (byHead.has(root.base.ref) && !seen.has(root.base.ref)) {
    seen.add(root.base.ref);
    root = byHead.get(root.base.ref)!;
  }
  const tree: T[] = [];
  const queue = [root];
  const visited = new Set<string>();
  while (queue.length) {
    const next = queue.shift()!;
    if (visited.has(next.head.ref)) continue;
    visited.add(next.head.ref);
    tree.push(next);
    queue.push(...all.filter((p) => p.base.ref === next.head.ref).sort((a, b) => a.number - b.number));
  }
  return tree;
}

function reviewStateOf(state: string): InboxItem["reviewDecision"] {
  return state === "APPROVED" ? "approved" : state === "CHANGES_REQUESTED" ? "changes_requested" : "commented";
}

/** Position of each branch in chains of PRs based on each other (bottom = 1). */
function chainPositions(prs: Array<{ head: string; base: string }>): Map<string, StackPosition> {
  const heads = new Set(prs.map((p) => p.head));
  const children = new Map<string, string[]>();
  for (const p of prs) children.set(p.base, [...(children.get(p.base) ?? []), p.head]);
  const positions = new Map<string, StackPosition>();
  // Each PR whose base isn't another PR starts a stack; everything built on it,
  // across every branch, belongs to that stack.
  for (const root of prs.filter((p) => !heads.has(p.base))) {
    const depth = new Map<string, number>([[root.head, 1]]);
    const queue = [root.head];
    while (queue.length) {
      const head = queue.shift()!;
      for (const child of children.get(head) ?? []) {
        if (depth.has(child)) continue;
        depth.set(child, depth.get(head)! + 1);
        queue.push(child);
      }
    }
    if (depth.size < 2) continue;
    for (const [head, index] of depth) positions.set(head, { index, size: depth.size, nativeStack: null });
  }
  return positions;
}

/** Keeps stacks together (bottom first), most recently updated stack first. */
function sortByStack(items: InboxItem[]): InboxItem[] {
  const byBranch = new Map(items.map((i) => [i.branch, i]));
  const rootOf = (item: InboxItem): string => {
    let current = item;
    const seen = new Set<string>();
    while (byBranch.has(current.base) && !seen.has(current.base)) {
      seen.add(current.base);
      current = byBranch.get(current.base)!;
    }
    return current.branch;
  };
  const groups = new Map<string, InboxItem[]>();
  for (const item of items) groups.set(rootOf(item), [...(groups.get(rootOf(item)) ?? []), item]);
  const latest = (group: InboxItem[]) => Math.max(...group.map((i) => (i.updatedAt ? Date.parse(i.updatedAt) : 0)));
  return [...groups.values()]
    .map((group) => group.sort((a, b) => (a.stack?.index ?? 0) - (b.stack?.index ?? 0)))
    .sort((a, b) => latest(b) - latest(a))
    .flat();
}

/** GitHub's messages end with a docs link and may hide the reason in `errors`. */
function cleanGitHubError(error: unknown): unknown {
  if (error instanceof ReviewError || error instanceof PileGitHubError) return error;
  const status = (error as { status?: number }).status;
  if (!status) return error;
  const data = (error as { response?: { data?: { message?: string; errors?: Array<{ message?: string } | string> } } }).response?.data;
  const detail = data?.errors?.map((e) => (typeof e === "string" ? e : e.message)).filter(Boolean).join("; ");
  const message = (detail || data?.message || (error as Error).message).replace(/ - https:.*$/, "");
  return new ReviewError(status >= 400 && status < 500 ? status : 502, `GITHUB_${status}`, message);
}

/**
 * A row reused from before (same update time and head) still takes auto-merge from the
 * fresh list: turning it on elsewhere doesn't always change either.
 */
function autoMergeFlag(pr: { auto_merge?: unknown }): { autoMerge: true } | { autoMerge: undefined } {
  return pr.auto_merge ? { autoMerge: true } : { autoMerge: undefined };
}

/**
 * A PR's auto-merge in a GitHub stack (`stack`: its entries, bottom first; null: not in one).
 * There, one request covers the PR it was turned on from and every open PR below it, merged
 * together once all are ready; GitHub keeps it on the topmost of them (see enableAutoMerge),
 * and says nothing of it on the others. So a PR's own, with the PRs it covers; or, from a
 * PR above, the one covering this PR.
 */
function stackAutoMerge(stack: StackEntry[] | null, own: AutoMerge | null, method: AutoMerge["method"] | undefined): AutoMerge | null {
  if (!stack) return own;
  const open = stack.filter((e) => e.ref.kind === "pr" && (e.state === "open" || e.state === "draft"));
  const at = open.findIndex((e) => e.isCurrent);
  if (at < 0) return own;
  const upTo = (i: number) => open.slice(0, i + 1).map((e) => (e.ref as { number: number }).number);
  if (own) return { ...own, stack: upTo(at) };
  // (Only one at a time; were reads to lag a move up the stack, the topmost is the latest.)
  let holder = -1;
  for (let i = at + 1; i < open.length; i++) if (open[i].autoMerge) holder = i;
  if (holder < 0) return null;
  return { method: method ?? "squash", enabledBy: null, enabledAt: null, stack: upTo(holder), heldBy: (open[holder].ref as { number: number }).number };
}

/** Auto-merge as the PR read says it: REST `auto_merge`, or GraphQL's `autoMergeRequest` in the same shape. */
function autoMergeOf(pr: FullPR): AutoMerge | null {
  const auto = pr.auto_merge as { merge_method?: string; enabled_by?: { login: string } | null; enabled_at?: string | null } | null | undefined;
  if (!auto) return null;
  return { method: (auto.merge_method as AutoMerge["method"]) ?? "squash", enabledBy: auto.enabled_by?.login ?? null, enabledAt: auto.enabled_at ?? null };
}

/** The entries the current one is built on, bottom first. */
function ancestors(stack: StackEntry[]): StackEntry[] {
  const byBranch = new Map(stack.map((e) => [e.branch, e]));
  const chain: StackEntry[] = [];
  let entry = stack.find((e) => e.isCurrent);
  while (entry && byBranch.has(entry.base) && !chain.includes(byBranch.get(entry.base)!)) {
    entry = byBranch.get(entry.base)!;
    chain.unshift(entry);
  }
  return chain;
}

/** Someone's latest review asks for changes. */
function changesRequested(reviews: Array<{ user: { login: string } | null; state: string; submitted_at?: string | null }>): boolean {
  return [...latestReviews(reviews as Parameters<typeof latestReviews>[0]).values()].some((r) => r.state === "CHANGES_REQUESTED");
}

/**
 * A file's lines. A final newline ends the last line rather than starting another; git's
 * output has had it taken off already (a blank last line is still a line).
 */
const linesOf = (text: string, fromGit: boolean) => (text === "" ? [] : (fromGit ? text.replace(/\r$/, "") : text.replace(/\r?\n$/, "")).split("\n"));

/** A summary marked unread (see ChecksSummary.unread) when `unread`. */
const unreadIf = (unread: boolean, summary: ChecksSummary): ChecksSummary => (unread ? { ...summary, unread: true } : summary);

/** The rules, as part of a cache key: names, and the app each must come from. */
const rulesKey = (required: RequiredChecks) => [...required].sort().map((name) => `${name}${required.apps?.has(name) ? `@${required.apps.get(name)}` : ""}`).join(",");

/** Whether a PR comes from a fork (its head branch isn't this repo's). */
const fromFork = (pr: ListedPR) => {
  const head = pr.head as { fork?: boolean; repo?: { full_name?: string } | null };
  const base = pr.base as { repo?: { full_name?: string } };
  // (A fork deleted since: no repo at all.)
  return !!head.fork || head.repo === null || (!!head.repo?.full_name && !!base.repo?.full_name && head.repo.full_name !== base.repo.full_name);
};

/** The branch a stack lands on: the base of its bottom entry (no other entry's branch). */
export const landing = (stack: StackEntry[], from: string, defaultBranch: string): string | undefined => {
  // From this PR down its bases, stopping at the default branch (a release PR heading
  // from it, develop → main say, isn't where this one lands).
  let entry = stack.find((e) => e.branch === from);
  if (!entry) return undefined;
  for (let hops = 0; hops < 50 && entry.base !== defaultBranch; hops++) {
    const below = stack.find((e) => e.branch === entry!.base);
    if (!below) break;
    entry = below;
  }
  return entry.base;
};

/** How a stack entry is named in a merge message: its PR number, or its branch. */
const entryName = (e: StackEntry) => (e.ref.kind === "pr" ? `#${e.ref.number}` : e.branch);

/**
 * An inbox row's checks, judged by the trunk's required ones as far as the inbox query
 * can tell (it has counts, not names): nothing required, or GitHub's own merge state for
 * a PR on the trunk (CLEAN, UNSTABLE or HAS_HOOKS: every required check passed).
 */
function inboxChecks(summary: ChecksSummary | null, node: InboxNode, required: RequiredChecks | null, trunk: string): ChecksSummary | null {
  if (!summary) return summary;
  // (Only when the rules are known to require some: on an unprotected trunk, or when
  // they can't be read, GitHub says UNSTABLE for any failing check.)
  const passing = !!required?.size && node.baseRefName === trunk && ["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(node.mergeStateStatus ?? "");
  return passing ? { ...summary, required: { failing: [], waiting: [] } } : summary;
}

const NOTES_LOCK_WAIT_MS = 250;

/** What the notes store threw, as an answer: busy (try again), no such note, or no text. */
function noteError(error: unknown, empty?: "EMPTY_NOTE" | "EMPTY_REPLY"): Error {
  const message = (error as Error).message;
  if (error instanceof NotesBusyError) return new ReviewError(503, "NOTES_BUSY", message);
  if (/No note with id/.test(message)) return new ReviewError(404, "NOTE_NOT_FOUND", message);
  if (empty && /needs some text/.test(message)) return new ReviewError(400, empty, message);
  return error as Error;
}
