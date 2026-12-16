# Changelog

## 1.0.1

- **Removed: opening PRs in the browser.** `pile submit --open`, `pile init --open-pr`, and the setup question that turned it on are gone. It didn't reliably open anything. A leftover `pile.autoOpenPR` in your git config is ignored.
- `pile init` no longer asks whether to open PRs in the browser. Without a terminal, it no longer shows "Press enter" prompts, and it says when the repository has no remote or GitHub login yet. Its next steps end with `pile submit --stack` and `pile review`.
- `pile submit` without a remote says to add one with `git remote add`, instead of sending you back to `pile init`.
- The README is shorter, with a quick start, a comparison with `gh stack` and Graphite, and a privacy section. A new Claude Code plugin teaches Claude to use pile.

## 1.0.0

### The review app

`pile review` opens a local web app for reviewing (see [docs/review.md](docs/review.md)).

- **Inbox** of every open PR and local branch, grouped into needs review, yours, local and others, with a readiness status per row (draft, in review, changes requested, checks failing, approved, ready to merge), checks, comments and size. Search, tabs and keyboard navigation.
- **Stacks**, including stacks that branch: each branch gets its own lane, in the inbox and on the PR page.
- **PR page** with the stack, description, discussion, checks, reviewers, labels and assignees, and a diff with a file tree, split and unified layouts, syntax highlighting, word-level changes, expandable context and viewed-file tracking.
- **Reviewing**: comment on any line of the old or new code, reply in discussions, and submit reviews (comment, approve, request changes) with inline comments.
- **Editing**: request and remove reviewers, set labels (creating new ones) and assignees, and move your own PRs between draft and ready for review.
- **Title, description and media**: edit a PR's title and description in place, and paste or drop images and videos into the description and discussion; the GitHub CLI (2.99+) uploads them so they show inline on GitHub, videos with its player.
- **Checks**: re-run one GitHub Actions check or every failed one; running checks update live.
- **Merging** one PR, or a stack up to a PR, with the same rules as `pile merge`. When a stack merge is blocked it says why once per reason, with the PRs it's about, not once per PR.
- **Merge when ready**: turn on GitHub's auto-merge from the PR page (shown in the inbox too), following GitHub's own answer on whether it can, and saying why when it can't. On a GitHub stack it becomes **Merge stack when ready**, covering the PR and every one below it; each covered PR shows it and can cancel it.
- **Required checks**: a PR is ready when the trunk's required checks pass, as GitHub decides; optional failing checks are shown but don't block. Required checks that haven't reported show as expected, and checks that couldn't be read never show as ready.
- **One review verdict everywhere**: the inbox, the PR page and the stack all use GitHub's verdict, so a PR no longer shows Approved in one place and In review in the next. A stack merge waits for every PR below it, review included.
- **Statuses stay right** across a stack after a change, catch up with changes made elsewhere, and never step back to an older state.
- **Prepare a PR locally**: write the description, add images and videos, preview it, and `pile submit` opens the PR from it. Drafts are kept until the PR has their text and every file.
- **Descriptions render GitHub's markdown as GitHub does** (`<details>` included), and videos play through instead of restarting when the page refreshes.
- **Syntax highlighting** in diffs knows what's open above each hunk, so code isn't colored as a comment or string.
- **Inbox designs**: seven alternative layouts to try, behind `PILE_INBOX_VARIANT` or `?inbox=`.
- Fast: the inbox answers in about 150 ms and PRs open from a warm cache; statuses never flash back to "Open" while data refreshes.
- Light and dark themes, picked from the account menu; preferences saved in `~/.config/pile/review.json`.
- Local only: listens on 127.0.0.1 behind a per-run access token.

### Notes for your agent

Review an agent's work like a colleague's (see [docs/agent-notes.md](docs/agent-notes.md)).

- Leave **notes for your agent** on any line of a diff (old or new code) or on a whole branch, in the discussion. On local branches every comment is a note; on PRs the comment boxes switch between a GitHub comment and a note. Notes can be edited.
- **`pile notes`** hands them over as instructions with the code around each line (`claude "$(pile notes)"`); `--json` for structured output.
- The agent answers: `pile notes done <id> -m "what changed"` resolves a note with a summary, `pile notes reply` asks or pushes back. Replies show up live in the review app, and replying to a resolved note reopens it.
- Notes stay on your machine in `.pile/`, kept out of `git status`.

### GitHub stacks

- `pile submit` registers your stack as a GitHub stack (bottom to top), adds new PRs on top, and rebuilds it when branches moved. A diverging branch stays outside, with a note. PRs opened outside pile (`gh`, the website) are found by branch; when a stack can't be registered, submit says which branch is in the way.
- The review app shows GitHub's stack when a PR is in one, and labels stacks it inferred from branches as "Linked by branches".

### Merging

- `pile merge` merges native GitHub stacks through GitHub's asynchronous merge endpoint.
- The rules for what blocks a merge are shared between `pile merge` and the review app.
- A stack merge lands every PR on the trunk, in order, one commit each: PRs pile didn't open are retargeted too, and a PR is never merged into the branch below it.

### Commands

- Every command works non-interactively: `--json`, `--no-interactive` and `-y` behave the same everywhere; missing input exits with code `2` and names the valid choices. `pile commands --json` describes the whole CLI.
- PR commands take a target: a branch, a PR number or a PR URL.
- New: `pile up`, `down`, `top`, `bottom`, `track`, `untrack`.
- Fixes to `move`, `rename` and `delete`; failures exit non-zero.
- `create` and `modify` show what the commit hooks print and take `--no-verify`. When a hook fails they name the failed step, show its last lines (the full log is saved, or printed with `--verbose`) and say what state it left: no branch created, changes still staged.
- Branch names from long messages are cut at a whole word.
- `submit -b <text>` (or `-b -` for stdin) sets the PR body; new PRs otherwise start from the repository's pull request template.
- `status --body` and `--comments` show a PR's description and comments, also in `--json`.
- `pile log` draws stacks that branch like `git log --graph`, joining each branch where it forks (it used to draw every join at the trunk).

### Performance and robustness

- GitHub reads run in parallel with timeouts; the review app reads over GraphQL where it can and falls back to REST when GraphQL is unavailable.
- pile state is read with one `git config` call and git runs without a shell; `pile log` is about 25x faster on large repos and `pile status` about 3x faster.

### Breaking

- Node.js 20 or later is required.
