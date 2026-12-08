# node-repo-tooling

Shared lint/format tooling for the repo fleet, plus `sync.mjs`, the script that
distributes it. This repo is the single source of truth for tool configuration
and pinned tool versions; every other repo receives its tool configs and tool
versions from here and owns none of them (its own `scripts` excepted).

## What lives here

| File                                                                              | Role                                                                                                                                            |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync.mjs`                                                                        | the distributor (see below)                                                                                                                     |
| `.prettierrc.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.markdownlint-cli2.jsonc` | the tool configs; edited here, copied everywhere                                                                                                |
| `.gitignore`, `.prettierignore`                                                   | append-only                                                                                                                                     |
| `.github/workflows/ci.yml`                                                        | the shared CI — a reusable workflow (lint + test jobs) whose logic lives only here and reaches every calling repo without a re-sync             |
| `templates/ci-caller.yml`                                                         | the thin caller sync writes into each target's `.github/workflows/ci.yml`                                                                       |
| `.husky/pre-commit`                                                               | the shared hook (`npx --no-install lint-staged`)                                                                                                |
| `package.json`                                                                    | the **version registry**: the pinned `devDependencies` every repo runs                                                                          |
| `.pi-lens.json`                                                                   | pi-lens config; merged into targets — pins `format.enabled = false` so pi-lens never prettier-formats against oxfmt, other keys stay repo-owned |

## Usage

1. Sync the configs into the target:

   ```sh
   node /root/node-repo-tooling/sync.mjs            # target = cwd
   node /root/node-repo-tooling/sync.mjs /root/tbox # explicit target
   ```

2. `npm install` in the target.
3. Run one formatting pass: `npm run fmt && npm run fmt:md && npm run fmt:json`.
   An established repo is expected to be reformatted by the shared configs on
   first adoption; until that commit lands, its CI lint steps fail on style
   divergence alone.
4. Commit the result.

The toolchain needs Node ≥ 22.22.1 (declared in `engines` here; targets keep
their own engine settings).

The target must be an existing npm repo inside a git checkout; anything else is
refused before a single file is written. To audit the fleet without writing, use
`--check`: it reports what would change and exits 1 when anything would.
Warnings — repo-owned entries kept as designed — are informational and never
fail the check, so an audit greps for them separately.

```sh
node /root/node-repo-tooling/sync.mjs --check /root/tbox
while read -r repo; do
	output=$(node /root/node-repo-tooling/sync.mjs --check "$repo")
	case "$output" in *"would change"*) echo "$repo: needs sync";; esac
	case "$output" in *"warning:"*) echo "$repo: review warnings";; esac
done < repos.txt
```

## What sync does

1. **Copies the four tool configs whose contents differ.** The tooling repo owns
   these files; per-repo overrides are what sync exists to eliminate.
2. **Copies `.husky/pre-commit`**, creating `.husky/` if needed, executable.
3. **Merges `scripts`, `devDependencies` and `lint-staged`** from this repo's
   `package.json` into the target's, with different ownership rules:
   - `devDependencies` and `lint-staged` are **registry-owned**: missing entries
     are added with the pinned values, entries the target already has are
     **overwritten with the pin** (logged as `update ... = ...`), and entries
     only the target has are left untouched. Bumping a pin here and re-running
     sync converges every repo.
   - `scripts` are **repo-owned**: missing ones are added; existing ones are
     kept, with a `warning:` line describing the difference. One exception: a
     `prepare` script that doesn't mention husky gains `&& husky`, so the copied
     hook is actually installed on the target's next `npm install`.
4. **Merges `.pi-lens.json`** so pi-lens's auto-format (prettier) never fights
   the oxfmt chain sync installs: the `format` switch is registry-owned (forced
   to `enabled: false`, with any other `format` settings preserved), while
   everything else in the target's file — `rules`, `ignore` — stays repo-owned.
5. **Guarantees `.gitignore` lines** (`node_modules/`, `.husky/_`) and the
   `.prettierignore` line (`package-lock.json`), appending only what is missing;
   creates the files if absent. Unlike the copied configs these two are
   append-only, because ignore lists are genuinely per-repo: a target's own
   entries (build output, coverage, vendored code) survive every sync.
6. **Distributes the shared CI caller** to the target's
   `.github/workflows/ci.yml` when it has none. A target's own workflow is
   **kept with a warning** — hand-written CI is never overwritten — and other
   workflow files in the target are reported, since they run alongside the
   caller.

The run is idempotent: a second run on an in-sync target changes nothing and
exits 0. The tooling repo's own `selftest` script is not given to targets. Tool
deps are the only devDependencies sync adds; TypeScript, vitest and the like
remain per-repo choices.

## Shared CI

The CI logic lives only in this repo, as a reusable workflow
(`.github/workflows/ci.yml`); synced repos hold just the thin caller from
`templates/ci-caller.yml`. Fixing a workflow bug or bumping a pinned action
version here is enough — every calling repo picks it up on its next run, with no
re-sync.

- **Jobs:** `Lint` (lint, format, markdown, json — fast-fail) and `Test`
  (typecheck, tests). Each step runs only when the target's `package.json`
  defines the matching script, so the same workflow fits repos with different
  script sets. Tests prefer `test:ci` over `test`, the convention for
  browser-heavy suites to define their CI-safe subset; `selftest` is recognized
  so this repo's own suite runs too.
- **Custom setup:** repos needing more than `npm ci` pass shell commands through
  the caller:

  ```yaml
  jobs:
    ci:
      uses: coreyryanhanson/node-repo-tooling/.github/workflows/ci.yml@main
      with:
        test-setup: npx playwright install --with-deps chromium
  ```

- **Manual runs:** the caller declares `workflow_dispatch`, so every synced repo
  gets a Run workflow button in its Actions tab.
- **This repo runs it too:** the reusable workflow also triggers directly on
  push/PR here, so `npm run selftest` gates changes to the distributor itself.

## Updating the fleet

Bump a tool version (or edit a config) here, commit, then re-run sync in every
repo: registry-owned entries are rewritten to the new pin, so every repo's
`npm install` resolves identical tool versions. Versions are pinned exactly (no
`^`) — a caret range would let repos resolve different versions while both
reporting in sync.

Two things sync deliberately does not do:

- **Removing a tool** from the registry does not remove it from targets; pruning
  stale entries is a manual step per repo.
- **Per-repo tool config** is not supported: the config files always converge on
  this repo's copies. If a repo needs extra lint rules, extend the shared config
  here so the whole fleet gets them. (The ignore files are the exception — sync
  only appends required lines to those, never removes a repo's own entries.)

## Self-check

```sh
npm run selftest
```

`test/sync.test.mjs` pins the behaviors that matter: registry-owned overwrite,
repo-owned scripts kept with a warning, idempotency, manifest indentation
preserved, the gitignore rules, the hook's executable bit, and the CI caller
rules (written when absent, a repo's own workflow never overwritten).
