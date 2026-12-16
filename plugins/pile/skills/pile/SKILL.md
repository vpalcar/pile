---
name: pile
description: Work with stacked pull requests on GitHub using the pile CLI. Use in a repository set up for pile (it has `pile.*` keys in its git config, or the user mentions pile), or when the user asks you to create a branch or PR on top of another, split work into a stack, submit, sync, restack, reorder or merge a stack, or check a PR's status.
allowed-tools: Bash(pile log), Bash(pile log *), Bash(pile status *), Bash(pile status), Bash(pile diff *), Bash(pile diff), Bash(pile commands *)
---

# Stacked pull requests with pile

Pile manages a stack of branches where each branch's parent is the branch below it, and each PR targets its parent's branch, so every PR shows only its own changes. `pile submit` opens the PRs and registers them as a native GitHub stack. Pile also keeps stacks that branch into a tree: two branches on the same parent.

## Run it the agent way

Every command works without a terminal. Always pass `--json`, and read the result rather than the screen output:

```bash
pile log --json
```

- Success: `{ "success": true, "data": … }` (`pile log --json` prints the stack object directly, without the wrapper). Failure: `{ "success": false, "error", "code", "hint" }`. Follow the `hint`.
- Exit codes: `0` success, `1` error, `2` input needed. On `2` (`NEEDS_INPUT`), `data.flag` or `data.arg` names what's missing and `data.choices` lists the valid values when they're known. Pick one and run the command again with it; ask the user if the choice isn't obvious.
- Destructive actions (deleting merged branches in `pile sync`, for example) need `--yes`. Only pass it when the user asked for that action.
- `pile commands --json` describes every command, argument and option. Check it before guessing a flag.

## Look before you change anything

```bash
pile log --json            # the stack, with the current branch
pile status --json         # the current branch's PR: draft or ready, base, checks, reviews, mergeable
pile status 42 --json      # the same for a branch name, PR number or PR URL
pile diff --json           # files changed against the parent branch
```

## Build a stack

```bash
pile create -am "Add the schema"       # new branch on top of the current one, committing all changes
pile create -am "Add the API"          # and another on top of that
pile create -i -am "Validate input"    # insert between the current branch and its children
```

- `-a` stages everything, untracked files included; `-u` stages tracked files only. Without either, only what's already staged is committed.
- Branch names are generated from the message (`12-16-add-the-schema`). Pass a name as the first argument to choose one.
- Commit hooks run as with `git commit`. When one fails, pile names the step; fix the cause rather than reaching for `--no-verify`.

To change a branch you're on, edit the files and run `pile modify -a` (squashes the branch into one commit) or `pile modify -a --amend` (amends the last commit only). Then `pile restack` rebases everything above it.

## Move around

`pile up`, `pile down`, `pile top`, `pile bottom`, and `pile checkout <branch>`. When a branch has several children, `up` and `top` need `--to <child>`.

## Submit

```bash
pile submit --stack --json                       # push and open or update a PR for every branch from the trunk up to here
pile submit --json -t "Title" -b - < body.md     # this branch only, with a title and a body from stdin
pile submit --stack --draft --json               # new PRs as drafts
```

New PRs start from the repository's PR template unless you pass `-b`. Write titles and bodies the way the repository already does; look at recent PRs if unsure.

## Keep it up to date

- `pile sync --json` fetches, updates the trunk, restacks every branch, and offers to clean up merged ones (that needs `--yes`).
- `pile restack --json` rebases every tracked branch onto its parent. On a conflict it stops: resolve the files, `git add` them, then `pile restack --continue`, or `pile restack --abort` to go back.
- Restack and sync touch every branch pile tracks, not only the current stack. `pile branches` lists them; `pile untrack <branch>` stops tracking a stale one (the git branch stays).

## Reshape

- `pile move --onto <branch>` puts the current branch, and everything above it, on a new parent. Use it to reorder a stack or to start a new line of a tree.
- `pile rename <new-name>`, `pile delete <branch>` (closes its PR and moves its children to its parent), `pile track <branch> --parent <parent>` for a branch made with plain git.

## Review and merge

- `pile review --approve -m "…"`, `pile review --request-changes -m "…"` or `pile review -m "…"` reviews the current branch's PR from the terminal. Only review when the user asks you to.
- `pile request alice bob` requests reviewers; `pile edit --ready`, `--draft`, `--title`, `--add-labels` change the PR.
- `pile merge <target> --json` merges a PR, or the stack from the bottom up to it, one commit per PR. It refuses when checks fail or changes are requested; don't pass `--force` unless the user says so. Merging is the user's decision: don't merge unless asked.

## When the user reviews in pile

The user may review your work in `pile review` and leave notes for you rather than GitHub comments. The `pile-notes` skill covers reading and answering them.

## Limits to know

- Pile works with GitHub only. Switching a PR between draft and ready uses GitHub's GraphQL API, which fails with `GRAPHQL_UNAVAILABLE` where GraphQL is blocked, such as some cloud sandboxes. Say so rather than retrying.
- GitHub stacks can't branch, so in a tree only one line is registered as the GitHub stack. `pile submit` says which PRs stay outside it.
- Operations that can't reach GitHub are queued and run when it's back. `pile log` shows whether pile is online.
