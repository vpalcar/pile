# Reviewing with `pile review`

`pile review` opens a local web app for everything that's waiting on you: pull requests to
review, your own pull requests, and local branches that aren't on GitHub yet. It runs on your
machine, talks to GitHub with your existing credentials, and understands stacks.

```bash
pile review           # the inbox
pile review 42        # straight to PR #42 (also a branch name or a PR URL)
pile review --no-open # print the link instead of opening the browser
```

![The inbox](https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-inbox.png)

## The inbox

What needs you, grouped:

| Tab | What's in it |
|-----|--------------|
| **Needs review** | Pull requests where your review was requested |
| **Yours** | Pull requests you opened |
| **Local** | Branches pile tracks that have no pull request yet |

Below "Waiting for your review", **Recently in review** lists the five pull requests with the
latest activity that are open (not drafts), one row each (with where they sit in their stack), so
what's moving is easy to spot without opening whole stacks.

Every row shows its readiness: **Draft**, **Local**, **In review**, **Changes requested**,
**Checks failing**, **Approved**, **Ready to merge**, plus the author, checks, comments and size.
Stacks are kept together as one card with a rail through their PRs, top of the stack first.
`1`–`4` switch tabs and `j` / `k` move through the list.

### Search

`⌘K` (or `/` on the inbox) searches every open pull request in the repository, not only
yours: by title, number (`#123`), branch or author. With nothing typed it suggests a few
pull requests and the actions; as you type, matches from your inbox show at once and the
rest of the repository follows from GitHub.

### Stacks that branch

A stack doesn't have to be a straight line. When several PRs are built on the same PR, each
branch of the stack gets its own lane, like `git log --graph`:

![A stack with three branches](https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-diverging.png)

The PR page shows the whole tree, with the PR you're on highlighted.

## A pull request

![A pull request](https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-pr.png)

From top to bottom:

- **Stack**: every PR in the stack with its status; click one to go there. `[` and `]` step
  through the inbox.
- **Description** and **Discussion**: comments, reviews and commits in order. Write a comment at
  the bottom (`c`); unsent text is kept if you navigate away.
- **Files**: the diff, with a file tree, split or unified layout (`s`), line wrapping (`w`), and
  syntax highlighting. "Show more lines" reveals context around each change. Mark files as
  viewed (`v`) to track your progress; `j` / `k` move between files.

On the right:

- **Status**: where the PR stands, what to do next, and the **Merge** button. The `⋯` menu opens
  the PR on GitHub (`o`), copies the checkout command, and turns your own PR back into a draft.
- **Checks**: each check with its duration. Hover a GitHub Actions check to re-run it, or re-run
  every failed one at once. While checks are running the page updates by itself.
- **Reviewers**, **Labels** and **Assignees**: click the icon next to each to change them. Changes
  apply when you close the picker. Typing a label that doesn't exist creates it.

### Images and videos

Paste, drop or pick (📎) images and videos in the description editor or the discussion box.
Each one goes in at the cursor as `![name](./file.png)` with a thumbnail below; removing the
thumbnail takes the reference out. On save, pile hands the text and the files to the GitHub CLI
(`gh pr edit` / `gh pr comment --attach`), which uploads them to GitHub, so they show inline
there just like files dropped in on github.com, videos with GitHub's player.

This needs [`gh`](https://cli.github.com) 2.99 or later, signed in with `gh auth login`, and
push access to the repository. PNG, JPEG, GIF, WebP and SVG images up to 10 MB; MP4, MOV and
WebM videos up to 100 MB (10 MB on free plans). Inline comments on code lines are text only:
`gh` can't attach to those.

### Commenting on code

Hover a line number and click **+** to comment on that line, on either side of the diff: on new
code, or on the old code to say the previous version was better. Comments become part of your
review and are sent together when you submit it.

![An inline comment](https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-diff.png)

### Submitting a review

**Review** (`r`) in the top bar opens the review: **Comment**, **Approve** or **Request changes**,
with an optional summary and any inline comments you've written. `⌘↵` submits. On your own PR
it's **Comment** only.

![Submitting a review](https://raw.githubusercontent.com/vpalcar/pile/main/docs/images/review-submit.png)

### Merging

When nothing blocks it, the status card offers **Merge**:

- **Merge #42**: just this PR, when it's based on the trunk.
- **Merge stack (3)**: every open PR from the bottom of the stack up to this one. Only the PRs
  this one is built on are included, never other branches of the stack.

pile won't merge a draft, a PR with failing or running checks, one where a reviewer requested
changes, or one GitHub says can't be merged; the card lists what's in the way. These are the same
rules as `pile merge`, which also uses the same merge method (`pile init --merge-method`). PRs
above a merged one move onto its base, and branches pile tracks locally are cleaned up. Merging
asks you to confirm first.

## Local branches

Branches you haven't submitted show up too, with their diff, commits and stack, so you can look
over your own (or an agent's) work before opening a pull request. Run `pile submit` to open one.

## Keyboard

Press `?` in the app for the full list, or `⌘K` for the command palette, which jumps to any PR,
file or action.

| Keys | Action |
|------|--------|
| `⌘K` | Command palette |
| `g` / `Esc` | Back to the inbox |
| `[` / `]` | Previous / next pull request |
| `j` / `k` | Next / previous file (or inbox row) |
| `v` | Mark file viewed, go to the next |
| `s` / `w` / `t` | Split ⇄ unified, wrap lines, file tree |
| `c` / `r` / `o` | Comment, review, open on GitHub |
| `⇧R` | Refresh |

## Preferences

The theme (in the menu under your avatar), the diff layout, line wrapping and the file tree are
saved in `~/.config/pile/review.json` (or `$XDG_CONFIG_HOME/pile/review.json`), so they carry
across repositories and restarts. Each repository also gets the same port on every run, which
keeps the files you've marked as viewed and unsent comments in your browser between runs.
`--port` picks a different one.

## GitHub's rate limit

`pile review` reads GitHub through GraphQL: the inbox is two searches (your open pull requests,
and those requesting your review) in one query, so it stays fast on repos with thousands of
open PRs, and each pull request page is one more query (about 1 point), out of 5,000 points
an hour. Searching the inbox or ⌘K looks through every open pull request on GitHub. That budget is
separate from GitHub's REST limit (5,000 requests an hour), which pile uses only for diffs
and for changes you make (comments, reviews, edits, merges). Diffs are cached in
`.git/pile/` and only downloaded again when they change.

Where GraphQL isn't available, pile reads over REST instead, following only your pull
requests and the ones waiting on you and rereading only what changed. Set
`PILE_REVIEW_REST=1` to always use REST.

### How fresh is what you see

A change you make in the app (ready for review, back to draft, a merge) shows at once on
every page that lists the pull request: its stack's other pages and the inbox. GitHub's reads
trail its writes (search by seconds, other reads by a moment), so pile keeps the newest state
it has seen for each pull request, ordered by GitHub's update time, and never lets an older
read bring an older state back. A page the server answers from its short cache is re-read
in the background, and the app asks again as soon as that's done, so a change made elsewhere
(`pile submit`, github.com) usually shows within seconds of opening a page; when the page is
read in the second or two GitHub itself trails the change, it shows after about 15 to 20 seconds.
On a page left open, changes show within about a minute: the page asks every minute, and the
server may answer from a copy up to 15 seconds old (the inbox: 20 seconds), so at most a
minute and a quarter. The refresh button (⇧R) reads everything again: the page, its stack and
the inbox. Auto-merge is the exception to ordering by GitHub's update time, as turning it on or
off doesn't change that time: reads are ordered by when they were made instead, allowing for how
far each may trail GitHub (a pull request's own read a few seconds, the inbox's search up to a
minute), so none can take back a newer state. Someone else turning it on or off shows on the
pull request's page at its next read (within about a minute), and in the inbox once its
search is a minute past the change, or past your own last change to it.

If either budget runs low, a banner says so and pile refreshes less often. If one runs out,
the app keeps showing what it has (a pull request still opens; only its files wait) until
the limit resets.

## Privacy and security

The app only listens on `127.0.0.1`. The link `pile review` opens carries a random access token,
which the page keeps for that tab; requests without it, or addressed to any other host name, are
refused. Nothing is sent anywhere except GitHub's API, using the same credentials as the rest of
pile (`gh auth login` or `GITHUB_TOKEN`).

Without GitHub access, `pile review` still works for local branches.
