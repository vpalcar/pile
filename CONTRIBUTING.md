# Contributing to pile

Thanks for helping. Bug reports, ideas and pull requests are all welcome. Everyone taking part
follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting a bug or asking for a feature

Open an [issue](https://github.com/vpalcar/pile/issues/new/choose). For a bug, include:
- what you ran;
- what you expected, and what happened instead;
- the output of `pile --version` and `node --version`.

If the output is long, run the command again with `--json` or `--verbose` and add the output.

Security problems are different: please don't open an issue. Follow [SECURITY.md](SECURITY.md)
instead.

## Setting up

You need Node.js 20+ and pnpm 9.

```bash
git clone https://github.com/vpalcar/pile.git
cd pile
pnpm install
pnpm build
pnpm -C packages/cli link --global   # optional: puts your build on the PATH as `pile`
```

The repository is a pnpm workspace with four packages:

| Package | What it is |
|---------|------------|
| `packages/core` | Git, the stack state kept in git config, and notes for your agent |
| `packages/github` | GitHub over REST and GraphQL: PRs, checks, stacks, merge rules, the offline queue |
| `packages/cli` | The `pile` command, and the server behind the review app. Published to npm as `pile-cli`. |
| `packages/review-web` | The review app's web UI, bundled into the CLI when it's built |

## Checks

Run these before opening a pull request:

```bash
pnpm build
pnpm typecheck
pnpm test
```

The tests make commits in scratch repositories, so git needs a user name and email set.

Changes to the review app also have an end-to-end run, which clicks through every screen against a
mock server in Chrome:

```bash
pnpm build
pnpm -C packages/review-web e2e
```

Some behavior, such as merging, statuses across a stack and agent notes, is modelled in
[Quint](https://quint-lang.org) under `docs/models/`. If you change that behavior, update the
model and run the commands at the top of its file.

## Pull requests

- Keep them small and focused. Pile is built for stacking, so feel free to send a stack with
  `pile submit --stack`.
- Add tests for what you changed, and screenshots or a short recording for changes to the review
  app.
- Describe the problem, the change, and how you tested it. The
  [pull request template](.github/pull_request_template.md) has a place for each.
- User-facing changes get a line in [CHANGELOG.md](CHANGELOG.md).

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
