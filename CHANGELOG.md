# Changelog

## [Unreleased]

Initial release.

- `sync.mjs`: distributes shared tool configs, pinned `devDependencies`, the
  husky hook and the `lint-staged` setup into a target repo, idempotently, with
  validate-before-write and a `--check` audit mode.
- Shared CI as a reusable workflow (`.github/workflows/ci.yml`): `Lint` and
  `Test` jobs that run only the scripts a repo defines; target repos receive a
  thin caller, so workflow fixes propagate without a re-sync.
- `.pi-lens.json` merged into each target so pi-lens's auto-format never fights
  the oxfmt chain.
