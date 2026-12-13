# Contributing to pile

Thanks for helping. This guide covers how to report problems, propose changes and get a pull
request merged.

## Before you start

- **Bugs:** search the [existing issues](https://github.com/vpalcar/pile/issues) first, then open
  one with the bug template. Include your `pile --version`, `node --version`, your OS, the
  commands you ran, and what they printed (`--json` or `--verbose` often says more).
- **Features and larger changes:** open an issue before you write code, so we can agree on the
  approach. Pile aims to stay small and predictable, so some ideas may not fit even when they're
  good.
- **Small fixes** (typos, docs, obvious bugs) can go straight to a pull request.

## Development setup

You need Node.js 20+ and pnpm 9.

```sh
git clone https://github.com/vpalcar/pile.git
cd pile
pnpm install
pnpm build
pnpm -C packages/cli link --global   # optional: your build on the PATH as `pile`
```

The repository is a pnpm workspace:

- `packages/core`: git, the stack state kept in git config, and notes for your agent
- `packages/github`: GitHub over REST and GraphQL (PRs, checks, stacks, merge rules)
- `packages/cli`: the `pile` command and the review app's server, published as `pile-cli`
- `packages/review-web`: the review app's UI, bundled into the CLI

## Making a change

1. Fork the repository and create a branch from `main`.
2. Keep the change focused. One pull request should do one thing. A bigger change can be a
   stack: `pile submit --stack`.
3. Build, typecheck and test:

   ```sh
   pnpm build
   pnpm typecheck
   pnpm test
   pnpm -C packages/review-web e2e   # if you changed the review app
   ```

   The tests make commits in scratch repositories, so git needs a user name and email.

4. If you changed behavior, update the README or `docs/`, and add a line to
   [CHANGELOG.md](CHANGELOG.md).
5. If you changed behavior that's modelled in `docs/models/` (merging, statuses, notes), update
   the [Quint](https://quint-lang.org) model and run the commands at the top of its file.
6. Open the pull request and fill in the template.

## Review app changes

**Every pull request that changes the review app needs screenshots or a screen recording.**

- For visual changes, show **before and after**.
- For interactions and flows, attach a short **screen recording**.
- If it looks different in light and dark themes, show both.

## Commit messages

Start with the area, then a short summary of what changes for the user
(`review: a stack merge says why once per reason`). Explain the *why* in the body when it isn't
obvious.

## Licensing of contributions

Pile is licensed under the [MIT License](LICENSE). By submitting a contribution, you agree that
it is licensed under the same terms and that you have the right to submit it.

## Code of Conduct

Everyone taking part in the project must follow the [Code of Conduct](CODE_OF_CONDUCT.md).
