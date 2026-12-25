# Contributing to vibebrake

Thanks for helping keep Claude Code sessions under human control.

`vibebrake` follows one simple rule: **Craft over bloat.**

## Ground rules

- **Zero runtime dependencies.** `dependencies` in `package.json` stays empty. Use Node.js 20+ built-ins only.
- **Zero AI and zero network calls.** Rules must stay fast, local, and deterministic.
- **Small, focused PRs.** Bug fixes, Windows/macOS/Linux hook edge cases, and clear docs are especially welcome.
- **Honest scope.** If a limitation cannot be guaranteed cleanly through Claude Code hooks, document it rather than faking it.

## Local setup

Requires Node.js 20 or later.

```sh
npm install
npm run lint
npm test
```

Both `npm run lint` and `npm test` must pass before opening a pull request.

## Reporting bugs

Open a [bug report](https://github.com/Rynia/vibebrake/issues/new?template=bug_report.md) with your OS/shell, Claude Code version, `vibebrake status` output, and steps to reproduce.

## Suggesting changes

Open a [feature request](https://github.com/Rynia/vibebrake/issues/new?template=feature_request.md) describing the real workflow pain first, before writing a large PR.
