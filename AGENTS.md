# node-repo-tooling

Single source of truth for the fleet's lint/format configs, pinned tool
versions, shared CI, changelog grammar and release flow. Consumer repos install
this as a git devDependency
(`github:coreyryanhanson/node-repo-tooling#v<x.y.z>`) and own none of it;
`sync.mjs` writes the artifacts into them. `README.md` is the full spec — read
it before changing behavior, and keep it in sync with the code.

## Commands

```sh
npm install
npx husky                                  # once after clone; hook is dead weight otherwise
npm run selftest                           # vitest run; the only test entry (no "test" script)
npm run selftest -- __tests__/sync.test.mjs # one file
npm run selftest -- -t "some test name"    # one test
npm run lint                               # oxlint --deny-warnings
npm run fmt:check && npm run lint:md && npm run lint:json   # what CI checks
npm run fmt / fmt:md / fmt:json            # fix side
```

Formatting is split: `oxfmt` owns JS/TS (tabs, width 80), `prettier` owns
md/json/yml, `markdownlint-cli2` lints md with MD013/MD010/MD024 relaxed for a
reason (see `.markdownlint-cli2.jsonc`). Never hand-format around this.

## Hard constraints

- **Zero runtime dependencies.** Every shipped script may import Node builtins
  only. Installed as a git devDependency, this package's devDependencies are not
  installed — a non-builtin import works in this checkout and breaks on every
  consumer.
- **`package.json` `files` is a pack contract**, asserted against
  `npm pack --dry-run` in `__tests__/pack.test.mjs`. A new file the tools read
  from their own install dir must be added there or installed copies break while
  the checkout still passes. `.gitignore`/`.prettierignore` never ship (pinned
  in `.npmignore`); sync appends their lines to targets instead.
- **Scripts must stay import-safe.** CLI work is guarded by
  `realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)`; tests
  import `sync.mjs`, `release.mjs`, `normalize-changelog.mjs` directly.
  `bin.mjs` spawns each script as a child process and must not switch to imports
  — an imported `sync --check` would run nothing and exit 0.
- **Exit codes are contract:** `sync --check` → 0 in sync, 3 drift, 1 error, 2
  usage. Audits depend on 3 vs 1.
- No `prepare` script (npm would run it inside every consumer install).
- `.pi-lens.json` pins `format.enabled: false` deliberately — pi-lens must not
  prettier-format against the oxfmt chain.
- Root config files are the fleet's copies. Editing one propagates on the next
  sync everywhere; per-repo overrides are not supported (ignore files are
  append-only and are the exception).

## Layout

- `sync.mjs` — distributor. Ownership rules that matter when editing it: tool
  configs copied; `devDependencies` + `lint-staged` registry-owned (overwritten
  with the pin); `scripts` repo-owned (warn, never overwrite) except `prepare`,
  which is added as `husky` or has `husky` appended with `&&` so the copied hook
  installs; `.gitignore`/`.prettierignore` append-only; CI caller written only
  when the target has no `.github/workflows/ci.yml`. Idempotent, validates
  before writing.
- `release.mjs` — release flow for any target repo
  (`node release.mjs <repo> <bump>`), chdirs into the target. Quality gate is
  the target's own `prepublishOnly` script; refuses rather than repairs.
- `normalize-changelog.mjs` — changelog grammar plus the release helpers; its
  export surface is the contract documented in `README.md` and pinned by tests,
  so do not widen it. Prose wrapping belongs to prettier, not here. The CLI
  rewrites in place and writes the file even when nothing changed; with no flags
  it is a no-op write.
- `.github/workflows/ci.yml` — reusable workflow holding all CI logic; targets
  hold only the thin caller from `templates/ci-caller.yml`. Fixing CI means
  editing here only.
- `.husky/pre-commit` — `npx --no-install lint-staged`; hook contents are shared
  too.

## Testing quirks

- `sync.test.mjs` calls the imported `sync()` against temp fixtures in-process;
  the `release`, `normalize-changelog` and `bin` suites spawn the scripts as
  child processes. The release e2e cases build scratch git repos with a local
  bare remote as `origin` and put stub `npm`/`npx` shims on `PATH` that answer
  `whoami`, registry probes, publish and staging — the real npm only runs local
  subcommands (`version`, `pack`, `ci --dry-run`). Real `git` and `npm` are
  required.
- The release suite dominates the ~20 s run; add pure-helper edge cases to
  `release-unit.test.mjs` rather than another spawned e2e case, and use
  `selftest -- <file>` / `-t <name>` while iterating.
- Bumping a devDependency pin here needs `npm install` (lockfile) committed with
  it; sync deliberately never touches a target's lockfile.

## Changelog and releases

- Add a bullet under `## [Unreleased]` in `CHANGELOG.md` for user-visible
  changes. Entries must sit under an approved `###` section (`New Features`,
  `Breaking Changes`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`,
  `Security`); anything above the first section or in an unknown section is
  refused by the release gate. An empty `[Unreleased]` blocks a release.
- Releasing this repo (not `release.mjs`): promote the changelog into
  `## [<version>] - <date>` in its own commit (`npm version` does not promote
  it), then `npm run selftest && npm version <bump> && git push --follow-tags`.
  The tag `v<version>` must match the manifest — CI checks it on every tag push.
- Pins are exact tags only (`#v<x.y.z>`), never branches or ranges; the package
  stays `private: true` and tags are the releases.
