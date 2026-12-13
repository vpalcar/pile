# Security policy

## Supported versions

Security fixes go into the latest release of `pile-cli` on npm. Please update before reporting.

## Reporting a vulnerability

Please don't report security problems in public issues. Instead, either:

- use GitHub's [private vulnerability reporting](https://github.com/vpalcar/pile/security/advisories/new), or
- email **vid@palcar.io**.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a
reply within a few days. Once there's a fix, it's released and the advisory is published, with
credit to you unless you'd rather not be named.

## Scope

The parts most worth a look:

- **The review app**: it's a local server that holds your GitHub access. It listens only on
  127.0.0.1 and requires a per-run access token.
- **GitHub tokens**: how pile reads and uses them.
- **Running git**: how pile runs git and handles branch names, PR titles and other text it gets
  from GitHub.
