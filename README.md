# Pile

**The AI-native stacked PR CLI for humans.**

[![npm](https://img.shields.io/npm/v/pile-cli?color=cb3837&label=npm)](https://www.npmjs.com/package/pile-cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)

Pile is a command-line tool for stacked pull requests on GitHub, with a review app built for a
world where AI agents write a lot of the code. The agent is a first-class author; you keep the
final say.

<p align="center">
  <a href="#why-i-built-it">Why</a> ·
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-review-app">Review app</a> ·
  <a href="#notes-for-your-agent">Notes for your agent</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#scripting-and-ai-agents">Scripting</a> ·
  <a href="#status-and-limits">Limits</a>
</p>

## Why I built it

At work I use Graphite every day, and I like it a lot. Stacking changed how I ship: a big change
becomes a few small PRs that build on each other, each one easy to review, and I keep working on
the next while the first is in review. But two things kept bugging me. Graphite is a paid,
per-seat product, which is a lot for side projects and small teams. And it was designed before
agents opened most PRs. It has added agent support since, but working with cloud agents in it
never felt natural to me.

GitHub now has stacked pull requests of its own, and pile builds on them. On their own, though,
they miss the ergonomics I'm used to: a stack can't branch into a tree, reordering it is painful,
and reviewing a stack on github.com is hard work.

The bigger shift is that agents now write a lot of my code, so most of my time goes into reviewing
it. Review became the bottleneck, and the tools didn't follow. I wanted one where an agent can
drive every command and take my review as instructions, while I still decide what's right and
what gets merged.

So pile does the stack bookkeeping. `pile create` adds a branch on top of the one you're on,
`pile submit --stack` opens or updates every PR, and `pile sync` keeps the whole tree rebased on
your trunk, branches and all. `pile review` opens a review app with an inbox, diffs, comments and
merging. On the lines an agent got wrong you leave notes, and `pile notes` hands them back as
instructions.


https://github.com/user-attachments/assets/5361df7b-2b36-41d7-ac35-524da4ac6597

## Features

- **Stacked branches**: create branches that build on each other, in a line or as a tree, and
  move one onto another parent with `pile move`.
- **Automatic rebasing**: `pile sync` fetches, updates the trunk, restacks every branch and cleans
  up what merged.
- **GitHub stacks**: `pile submit` opens and updates the PRs and registers them as a native
  [GitHub stack](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs).
  `pile merge` lands a whole stack in order.
- **A review app**: `pile review` opens an inbox and a diff viewer for every open PR and local
  branch. You can comment, approve, re-run checks and merge without leaving it.
- **Notes for your agent**: review an agent's work line by line and hand the notes over with
  `pile notes`.
- **Scriptable**: every command has `--json` output and a non-interactive mode.
- **Offline support**: operations are queued while you're offline and run when you're back.

## Install

```bash
npm install -g pile-cli
```

Or with `pnpm add -g pile-cli` or `yarn global add pile-cli`. Pile needs Node.js 20+, Git, and a
GitHub login through `gh auth login` or `GITHUB_TOKEN`.

<details>
<summary>From source</summary>

```bash
git clone https://github.com/vpalcar/pile.git
cd pile
pnpm install
pnpm build
pnpm -C packages/cli link --global
```

</details>

## Quick start

```bash
pile init                                # once per repository

pile create -am "Add database schema"    # a branch with a commit, on top of the current one
pile create -am "Add API endpoints"      # and another on top of that
pile log                                 # see the stack

pile submit --stack                      # push and open a PR for every branch
pile review                              # review in the browser

pile sync                                # after merging: update the trunk and restack
```

`pile log` draws the stack, with the branch you're on marked:

```
  main
  │
  ○ 03-22-add-database-schema
  │
  ● 03-22-add-api-endpoints  ← you are here
```

Use `pile up`, `pile down`, `pile top` and `pile bottom` to move around the stack, and
`pile checkout` (`pile co`) to pick a branch.

## How stacks work

Each branch's parent is the branch below it, and each PR targets its parent's branch, so a PR only
shows its own changes:

```
        ┌───┐
        │ 3 │  ← add-frontend-components
        └─┬─┘
        ┌─┴─┐
        │ 2 │  ← add-api-endpoints
        └─┬─┘
        ┌─┴─┐
        │ 1 │  ← add-database-schema
        └─┬─┘
        ──┴──  ← main
```

GitHub's [stacked pull requests](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs)
are the source of truth. `pile submit` registers the chain from the trunk up to your branch as a
GitHub stack, adds new PRs on top of it, and rebuilds it if branches moved. GitHub stacks can't
branch, so when a stack diverges, the branch that got there first keeps the GitHub stack and pile
says which PRs stay outside it.

When you change a branch in the middle, `pile restack` rebases everything above it. `pile merge`
lands a stack bottom to top, one commit per PR, each on the trunk.

## The review app

`pile review` opens a local web app for reviewing. The inbox shows everything open, grouped by what
it needs from you. Each pull request gets a page with its stack, description, discussion, checks
and diff.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-pr-light.png">
  <img alt="A pull request in pile review" src="https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-pr.png">
</picture>

- **Comment on any line** of the old or new code, reply in discussions, and submit reviews: comment,
  approve or request changes.
- **Merge** one PR or a whole stack, or turn on merge when ready.
- **Re-run checks**, request reviewers, and set labels and assignees.
- **Edit titles and descriptions**, and paste in images and videos.
- **Review local branches** too, so you can look over work before it's a PR.
- **Your machine only**: the app listens on 127.0.0.1 behind a per-run access token.

See [docs/review.md](docs/review.md) for the full guide and keyboard shortcuts.

## Notes for your agent

When an agent wrote the code, leave **notes for your agent** instead of GitHub comments. Notes go
on any line of the diff or on the whole branch, and they stay on your machine. Then hand them over:

```bash
claude "$(pile notes)"
```

The agent gets each note with the code around it. It resolves a note with
`pile notes done <id> -m "what changed"`, or answers with `pile notes reply`, and its replies show
up live in the review app. See [docs/agent-notes.md](docs/agent-notes.md).

## Commands

`target` is a branch name, a PR number (`42` or `#42`) or a PR URL, and defaults to the current
branch.

### Stacks

| Command | Alias | Description |
|---------|-------|-------------|
| `pile create -m "message"` | `c` | Create a stacked branch with a commit (`-a` stages everything, `-u` only tracked files) |
| `pile log` | `l` | Show the stack |
| `pile checkout [branch]` | `co` | Check out a branch (pick one if none is given) |
| `pile up [n]` / `pile down [n]` | `u` / `dn` | Move to the child or parent branch |
| `pile top` / `pile bottom` | `t` / `b` | Move to the top or bottom of the stack |
| `pile modify` | `m` | Amend or squash commits |
| `pile rename` | `rn` | Rename the current branch |
| `pile move` | `mv` | Move a branch onto a different parent |
| `pile restack` | `rs` | Rebase every branch onto its parent |
| `pile sync` | | Fetch, update the trunk, restack, clean up merged branches |
| `pile track [branch]` / `pile untrack [branch]` | | Start or stop tracking an existing branch |
| `pile delete [branch]` | `del` | Delete a branch, close its PR, reparent its children |

`create` and `modify` run your commit hooks like `git commit` does, and `--no-verify` skips them.
When a hook fails, pile names the failed step and shows its last lines. The full log is saved to
`.git/pile/last-hook.log`, or printed with `--verbose`.

### Pull requests

| Command | Alias | Description |
|---------|-------|-------------|
| `pile submit` | `s` | Push and create or update the PR (`--stack` for every PR in the stack, `--draft`, `--open`) |
| `pile status [target]` | `st` | Draft or ready, base, checks, reviews and mergeability (`--body`, `--comments`) |
| `pile diff [target]` | `d` | Files changed compared to the parent branch |
| `pile merge [target]` | | Merge the PR, or the stack up to it (squash by default) |
| `pile edit [target]` | | Edit the title, body, labels and more |
| `pile close [target]` | | Close the PR without merging |
| `pile add` | `a` | Stage files |

New PRs start from the repository's pull request template. `submit -b <text>` sets the body
instead, or `-b -` reads it from stdin.

### Reviews

| Command | Description |
|---------|-------------|
| `pile review [target]` | Open the review app on the inbox, a PR or a branch |
| `pile review --approve [-m "message"]` | Approve the PR from the terminal |
| `pile review --request-changes -m "message"` | Request changes |
| `pile review -m "comment"` | Comment |
| `pile request user1 user2 [--pr <target>]` | Request reviews |
| `pile notes` | Hand your notes to an agent (`--json`, `done`, `reply`) |

## Scripting and AI agents

Every command works without a terminal. Three global flags control this:

| Flag | Effect |
|------|--------|
| `--json` | Machine-readable output: `{ "success": true, "data": … }` or `{ "success": false, "error", "code", "hint" }` |
| `--no-interactive` | Never prompt, even in a terminal (also implied by `--json`, `CI`, or no TTY) |
| `-y, --yes` | Confirm destructive actions, such as deleting merged branches in `pile sync` |

When a command needs input it can't prompt for, it exits with code `2` and names what is missing,
including the valid choices when they are known:

```bash
$ pile checkout --json
{
  "success": false,
  "error": "No branch given and no terminal to pick one",
  "code": "NEEDS_INPUT",
  "hint": "Pass <branch>. Choices: main, add-schema, add-api",
  "data": { "arg": "branch", "choices": ["main", "add-schema", "add-api"] }
}
```

Exit codes are `0` for success, `1` for an error and `2` when input is needed. `pile commands --json`
describes every command, argument and option, so agents can discover the CLI.

Pile mostly talks to GitHub through the REST API. Switching a PR between draft and ready for review
is the exception: GitHub only offers it through GraphQL. Where GraphQL is blocked, for example in
Claude Code cloud sessions, those operations fail with `GRAPHQL_UNAVAILABLE`.

## Configuration

Pile keeps its settings and branch relationships in the repository's local git config, so nothing
is added to your working tree:

```bash
git config --get-regexp '^pile\.'           # trunk, remote, mergeMethod, autoOpenPR
git config --get-regexp 'branch\..*\.pile-' # each branch's parent, base commit, title and PR
```

Set them with `pile init --trunk main --remote origin --merge-method squash`. Caches and the
offline queue live in `.git/pile/`. The review app's preferences, such as theme and diff layout,
live in `~/.config/pile/review.json`.

## Status and limits

Pile is young (started in March 2026) and mostly built by one person, so expect rough edges. What
it doesn't do yet:

- **The review app only runs locally.** You can't review from your phone, and to share a PR with
  a teammate in pile, they have to run `pile review` themselves. A version you can open anywhere
  and share with a link is what I'm working on next.
- **GitHub only.** Switching a PR between draft and ready needs GitHub's GraphQL API, so it fails
  where GraphQL is blocked.
- **GitHub stacks can't branch.** Pile keeps your whole tree locally, but only one line of it is
  registered as the GitHub stack.
- **It's not a team platform.** There's no merge queue, insights or team management like
  Graphite has. Pile is shaped around one workflow: stacking, reviewing and handing feedback back
  to an agent.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build and
test pile locally. Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
