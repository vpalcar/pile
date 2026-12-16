# Pile

**The AI-native stacked PR CLI for humans.**

Stacked PRs on GitHub with a local review app, where your review notes go to your coding agent and not to your teammates.

[![npm](https://img.shields.io/npm/v/pile-cli?color=cb3837&label=npm)](https://www.npmjs.com/package/pile-cli) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)

```bash
npm i -g pile-cli
```

```bash
gh auth login                    # once, if you haven't
pile init                        # once per repository
pile create -am "Add a schema"   # a branch with a commit, on top of the current one
pile submit -s                   # a PR for every branch in the stack
pile review                      # review it in the browser
```

Why I built it and how I use it: [palcar.io/pile](https://palcar.io/pile).

https://github.com/user-attachments/assets/c828a6e9-58fe-438a-a2d3-99c2cc04cdb0

Pile is a command-line tool for stacked pull requests on GitHub, with a review app built for a world where AI agents write a lot of the code. The agent is a first-class author; you keep the final say.

I used Graphite every day at work and liked it a lot, but its per-seat pricing is unnecessarily expensive, and it isn't a good experience with cloud agents running in sandboxes. GitHub's own stacks, which pile builds on, can't branch into a tree, make reordering painful, and are hard to review on github.com. Now that agents write a lot of my code, review is where my time goes, so I wanted a tool an agent can drive and take my review as instructions, while I still decide what gets merged.

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#the-review-app">Review app</a> ·
  <a href="#notes-for-your-agent">Notes for your agent</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#scripting-and-ai-agents">Scripting</a> ·
  <a href="#status-and-limits">Limits</a>
</p>

## Features

GitHub has [stacked pull requests](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs) built in, and pile builds on them. What it adds:

- **A review app on your machine**: `pile review` opens an inbox of every open PR and local branch, grouped by what it needs from you, and a page per PR with its stack, discussion, checks and diff. You can comment, approve, re-run checks and merge without leaving it.
- **Notes for your agent**: review an agent's work line by line, and the notes go to the agent with `pile notes`, not to GitHub. The agent answers in the app.
- **Trees**: a stack can branch, with two branches on the same parent. Pile keeps the whole tree and moves branches around it with `pile move`.

And the rest of what you'd expect:

- **GitHub stacks**: `pile submit` opens and updates the PRs and registers them as a native GitHub stack. `pile merge` lands a whole stack in order.
- **Automatic rebasing**: `pile sync` fetches, updates the trunk, restacks every branch and cleans up what merged.
- **Reordering**: `pile move --onto <branch>` puts a branch, and everything above it, on another parent, so you can reorder a stack or start a new line of a tree.
- **Scriptable**: every command has `--json` output and a non-interactive mode.
- **Offline support**: operations are queued while you're offline and run when you're back.

## Pile, gh stack and Graphite

|  | Pile | GitHub stacks (`gh stack`) | Graphite |
|---|---|---|---|
| Trees (two branches on one parent) | Yes, kept locally; one line of it is the GitHub stack | No, a stack is an ordered chain | Yes, in the CLI |
| Reordering | `pile move` puts a branch on another parent | `gh stack modify` | `gt reorder`, `gt move` |
| Reviewing a stack | In a local app: an inbox, and each PR's page shows the whole stack next to that PR's diff | On github.com: a stack map, and each PR's diff on its own page | On graphite.com: the stack next to each PR, one PR at a time |
| Notes for your agent | `pile notes` hands your notes to the agent, which answers in the app | No | Cursor cloud agents on the PR page, for the PR's author, with a paid Cursor plan |
| Account | Your GitHub login | Your GitHub login | A Graphite account, signed in with GitHub |
| Price | Free and open source (MIT) | Included in every github.com plan | Free for personal repositories; $20 or $40 per seat per month for teams, billed annually |

Checked against [GitHub's stacked PR docs](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests), [the `gh stack` commands](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands), and Graphite's docs on [stacks](https://graphite.com/docs/navigate-stack), [reviews](https://graphite.com/docs/review-pull-requests), [agents](https://graphite.com/docs/agents) and [pricing](https://graphite.com/pricing), in December 2026. Graphite also has a merge queue, insights and team features that pile doesn't.

## Install

```bash
npm install -g pile-cli
```

Or with `pnpm add -g pile-cli` or `yarn global add pile-cli`. Pile needs Node.js 20+, Git, and a GitHub login through `gh auth login` or `GITHUB_TOKEN`.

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

Use `pile up`, `pile down`, `pile top` and `pile bottom` to move around the stack, and `pile checkout` (`pile co`) to pick a branch.

## How stacks work

Each branch's parent is the branch below it, and each PR targets its parent's branch, so a PR only shows its own changes:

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

GitHub's [stacked pull requests](https://docs.github.com/en/pull-requests/get-started/about-stacked-prs) are the source of truth. `pile submit` registers the chain from the trunk up to your branch as a GitHub stack, adds new PRs on top of it, and rebuilds it if branches moved. GitHub stacks can't branch, so when a stack diverges, the branch that got there first keeps the GitHub stack and pile says which PRs stay outside it.

When you change a branch in the middle, `pile restack` rebases everything above it. `pile merge` lands a stack bottom to top, one commit per PR, each on the trunk.

## The review app

`pile review` opens a local web app for reviewing. The inbox shows everything open, grouped by what it needs from you. Each pull request gets a page with its stack, description, discussion, checks and diff.

- **Comment on any line** of the old or new code, reply in discussions, and submit reviews: comment, approve or request changes.
- **Merge** one PR or a whole stack, or turn on merge when ready.
- **Re-run checks**, request reviewers, and set labels and assignees.
- **Edit titles and descriptions**, and paste in images and videos.
- **Review local branches** too, so you can look over work before it's a PR.
- **Your machine only**: the app listens on 127.0.0.1 behind a per-run access token.

See [docs/review.md](docs/review.md) for the full guide and keyboard shortcuts.

## Notes for your agent

When an agent wrote the code, leave **notes for your agent** instead of GitHub comments. Notes go on any line of the diff or on the whole branch, and they stay on your machine. Then hand them over:

```bash
claude "$(pile notes)"
```

https://github.com/user-attachments/assets/00b81de3-4533-49a7-9fdf-ba0378888dd0

The agent gets each note with the code around it. It resolves a note with `pile notes done <id> -m "what changed"`, or answers with `pile notes reply`, and its replies show up live in the review app. See [docs/agent-notes.md](docs/agent-notes.md).

## Commands

`pile --help` lists every command, and `pile <command> --help` shows its options. A `target` is a branch name, a PR number (`42` or `#42`) or a PR URL, and defaults to the current branch.

## Scripting and AI agents

Every command works without a terminal. Three global flags control this:

| Flag | Effect |
|------|--------|
| `--json` | Machine-readable output: `{ "success": true, "data": … }` or `{ "success": false, "error", "code", "hint" }` |
| `--no-interactive` | Never prompt, even in a terminal (also implied by `--json`, `CI`, or no TTY) |
| `-y, --yes` | Confirm destructive actions, such as deleting merged branches in `pile sync` |

When a command needs input it can't prompt for, it exits with code `2` and names what is missing, including the valid choices when they are known:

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

Exit codes are `0` for success, `1` for an error and `2` when input is needed. `pile commands --json` describes every command, argument and option, so agents can discover the CLI.

Pile mostly talks to GitHub through the REST API. Switching a PR between draft and ready for review is the exception: GitHub only offers it through GraphQL. Where GraphQL is blocked, for example in Claude Code cloud sessions, those operations fail with `GRAPHQL_UNAVAILABLE`.

## Configuration

Pile keeps its settings and branch relationships in the repository's local git config, so nothing is added to your working tree:

```bash
git config --get-regexp '^pile\.'           # trunk, remote, mergeMethod, autoOpenPR
git config --get-regexp 'branch\..*\.pile-' # each branch's parent, base commit, title and PR
```

Set them with `pile init --trunk main --remote origin --merge-method squash`. Caches and the offline queue live in `.git/pile/`. The review app's preferences, such as theme and diff layout, live in `~/.config/pile/review.json`.

## How it's built

AI agents, mostly Claude Code, write most of pile's code in small pull requests. I decide what gets built, review the changes, and use pile every day on my own work, which is where most of the bugs turned up. The tests cover:

- **About 560 unit and integration tests** (Vitest) across the CLI, git, GitHub and review app packages. Most run real git in scratch repositories, against a fake GitHub.
- **A click-through of the review app** (Playwright) that goes through every component and state against a mock server, with 158 checks and a screenshot of each state.
- **[Quint](https://quint-lang.org) models** of the parts that are easy to get wrong: merging a stack, merge readiness, statuses, drafts and notes. They're in [docs/models](docs/models), checked by simulation and, for some, bounded proofs.
- **Real GitHub**: stacks, merging and reviews were also run against test repositories with two accounts.

The tests run before every release. There's no CI on pull requests yet.

## Privacy

- **Local only.** The review app listens on 127.0.0.1, and every request needs the random token in the link `pile review` opens. Requests addressed to any other host name are refused.
- **No telemetry.** Pile talks to GitHub's API and runs git, and nothing else: no analytics, crash reports or update checks.
- **Notes stay on your machine**, in `.pile/` in your repository, which git ignores.
- **Your GitHub token** comes from `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token`, and only goes to GitHub. The scopes `gh auth login` gives you are enough. With your own classic token, pile needs `repo`, and `read:org` to show team review requests. Pushing uses your git credentials, not the token.

## Status and limits

Pile is young (started in March 2026) and mostly built by one person, so expect rough edges. What it doesn't do yet:

- **The review app only runs locally.** You can't review from your phone, and to share a PR with a teammate in pile, they have to run `pile review` themselves. A version you can open anywhere and share with a link is what I'm working on next.
- **GitHub only.** Switching a PR between draft and ready needs GitHub's GraphQL API, so it fails where GraphQL is blocked.
- **GitHub stacks can't branch.** Pile keeps your whole tree locally, but only one line of it is registered as the GitHub stack.
- **It's not a team platform.** There's no merge queue, insights or team management like Graphite has. Pile is shaped around one workflow: stacking, reviewing and handing feedback back to an agent.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build and test pile locally. Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
