# Changelog

## [Unreleased]

## [0.1.1] - 2026-12-20

### Fixed

- `release.mjs` treats a bare directory entry in `files[]` (e.g. `src`) as a
  directory during the tarball assertion, matching npm, instead of refusing it
  as a missing file.

## [0.1.0] - 2026-12-08

### Added

- `sync.mjs` — installs the shared configs, pinned `devDependencies`, husky hook
  and `lint-staged` setup into a target repo, and keeps a shared-CI caller
  current by rewriting only its `uses:` ref. Idempotent and
  validate-before-write; a `devDependencies` overwrite that crosses a semver
  major warns. `sync --check` reports drift without writing: exit `0` in sync,
  `3` drift, `1` error, `2` usage.
- Shared CI as a reusable workflow plus a thin per-repo caller whose ref is a
  commit SHA.
- `release.mjs` — bumps, promotes `## [Unreleased]`, packs the verified bytes
  and publishes; `--stage` holds the tarball in npm staging for approval by
  hand, `--dry-run` rehearses the whole flow without writing to the registry. It
  refuses rather than repairs, so a bump with nothing to say, a `file:`
  dependency, a pin mismatch, an unnormalized changelog, content outside an
  approved `###` section or a version already published all stop the run.
- `normalize-changelog.mjs` — canonical section order and spacing, idempotent
  and fail-closed.
- `bin.mjs` — `node-repo-tooling sync | release | normalize-changelog`.
- Fleet-pinned `vitest`, so one runner version governs every repo.
