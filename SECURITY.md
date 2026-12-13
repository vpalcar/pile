# Security policy

Pile works with your GitHub access, runs git in your repositories, and serves a local review app
in your browser. We take security reports seriously.

## Reporting a vulnerability

**Don't open a public issue.** Report the vulnerability privately through
[GitHub's private vulnerability reporting](https://github.com/vpalcar/pile/security/advisories/new),
or email **vid@palcar.io**.

Please include:

- what the issue is and what an attacker could do with it
- the pile version (`pile --version`), Node.js version and OS
- steps to reproduce, or a proof of concept

We aim to acknowledge reports within 3 working days and to keep you updated until a fix ships.
We'll credit you in the release notes unless you'd rather we didn't.

## Supported versions

Only the latest release of `pile-cli` receives security fixes, so please stay current
(`npm install -g pile-cli@latest`).

## Scope

These are especially in scope:

- the review app's local server (`pile review`: 127.0.0.1 only, behind a per-run access token)
- how pile reads and uses your GitHub token
- how pile runs git with branch names, PR titles and other text from GitHub
- notes for your agent (`pile notes`) and what they hand to an agent
