# Contributing

Thanks for your interest in improving Local Figma MCP Bridge. See [README.md](README.md) for an overview of the project and how it works.

## Prerequisites

- Node.js 22 or later

## Setup and checks

```sh
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run build
npm test
```

Run all five checks before opening a pull request.

## Workflow

- One Issue maps to one pull request. Open or find an Issue first, except for trivial fixes such as typos.
- Name branches `<type>/<issue-number>-<short-summary>`, for example `fix/12-reconnect-timeout`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and pull request titles.
  Titles are at most 72 characters, imperative, lowercase, and have no trailing period.
- Fill in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md) and link the Issue with `Closes #<number>` or `Refs #<number>`.
- `main` is a protected branch: all changes must go through a pull request with the `Verify (Node 22)` CI check passing and the branch up to date with `main`.

## Language

Write all repository content in English: Issues, pull requests, commit messages, code comments, and documentation.

[README.ja.md](README.ja.md) is the Japanese translation of [README.md](README.md). Keep both files aligned when you change either one.

## Security

Do not report vulnerabilities in public Issues. Use [private vulnerability reporting](https://github.com/ikoba0911/local-figma-mcp-bridge/security/advisories/new) instead, as described in [SECURITY.md](SECURITY.md).

## Code of Conduct

Participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
