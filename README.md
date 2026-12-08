# node-repo-tooling

Shared lint/format tooling for the repo fleet, plus `sync.mjs`, the script that
distributes it. This repo is the single source of truth for tool configuration
and pinned tool versions; every other repo receives its tool configs and tool
versions from here and owns none of them (its own `scripts` excepted).

## What lives here

| File                                                                              | Role                                                                                                                                            |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync.mjs`                                                                        | the distributor (see below)                                                                                                                     |
| `normalize-changelog.mjs`                                                         | the changelog grammar (see below)                                                                                                               |
| `release.mjs`                                                                     | the release flow, run against any target repo (see below)                                                                                       |
| `bin.mjs`                                                                         | the bin: dispatches the three subcommands as child processes (see below)                                                                        |
| `.prettierrc.json`, `.oxlintrc.json`, `.oxfmtrc.json`, `.markdownlint-cli2.jsonc` | the tool configs; edited here, copied everywhere                                                                                                |
| `.gitignore`, `.prettierignore`                                                   | append-only                                                                                                                                     |
| `.github/workflows/ci.yml`                                                        | the shared CI — a reusable workflow (lint + test jobs) whose logic lives only here and reaches every calling repo without a re-sync             |
| `templates/ci-caller.yml`                                                         | the thin caller sync writes into each target's `.github/workflows/ci.yml`                                                                       |
| `.husky/pre-commit`                                                               | the shared hook (`npx --no-install lint-staged`)                                                                                                |
| `package.json`                                                                    | the **version registry**: the pinned `devDependencies` every repo runs                                                                          |
| `.pi-lens.json`                                                                   | pi-lens config; merged into targets — pins `format.enabled = false` so pi-lens never prettier-formats against oxfmt, other keys stay repo-owned |

## The changelog module

`normalize-changelog.mjs` is the fleet's one copy of the changelog grammar:
canonical `###` section order, duplicate-section merging, Unreleased promotion,
and list tightening — everything structural that prettier does not do. Prose
wrapping stays the consumer's prettier with the consumer's config; the grammar
only does the structural passes prettier cannot.

### Contract

The surface is exactly what the scripts use — nothing more. Every parsing and
rewrite function takes lines, not file text; the two file-edge helpers at the
end are the only ones that touch a path:

````js
export const FENCE_LINE;      // RegExp — ``` or ~~~ fence open/close
export const LIST_ITEM;       // RegExp — -, *, +, or ordered bullet
export const SECTION_ORDER;   // string[] — canonical ### order

export function stripBlanks(lines);           // string[] → string[]
export function splitBlocks(src);             // string[] → [header, body][]

// promotion helpers (the release script's entry points)
export function findUnreleased(src);          // → string[] | null
export function hasUnreleasedEntries(src);    // → boolean
export function promoteUnreleased(src, version, date); // → string[] | null

// structural passes
export function tightenSpacing(src);          // → string[] | null
export function normalizeSections(src);       // → { lines, notes } | null

// strictness query — the release gate refuses on any problem
export function sectionProblems(src);         // → string[] (empty = compliant)

// file-edge helpers
export function readChangelog(path);          // → string[]
export function writeChangelog(path, lines);  // trailing newline managed here
````

- `null` always means _no change_: `promoteUnreleased` when there is no
  `## [Unreleased]` heading; `tightenSpacing` and `normalizeSections` when the
  input is already canonical (which covers files that are not changelogs at all
  — they pass through untouched).
- `normalizeSections`' `notes` describe what was done and are printed to stderr
  by the CLI. A version block holding an unknown section heading is passed
  through unreordered (duplicates still merge); `sectionProblems` is the
  stricter query the release gate applies, refusing content outside an approved
  `###` section — the normalizer tolerates that shape, the gate does not.
- The rewrite is fail-closed: `normalizeSections` throws when the rewrite would
  lose any section body, and the CLI exits 1 on the first refusal. Throw
  messages are the contract.
- CLI:
  `node normalize-changelog.mjs [--sections] [--tighten] <file.md> [more.md …]`
  — rewrites in place.

### Prettier stability

Normalization output survives a downstream `prettier --write`: prettier
preserves list looseness either way, so a tightened file stays tight and a
normalized section layout stays put under the formatter. This is a documented
property pinned by one test (prettier as this repo's devDependency, used by
tests only — never a runtime or peer dependency of the grammar; prose wrapping
is the consumer's prettier with the consumer's config, and the consumer's
`fmt:md` owns the final bytes).

## The release script

`release.mjs` is the fleet's one release flow, run against a target repo given
as an argument (never the cwd — the script chdirs into the target once at entry,
so the same central copy releases any repo it is installed next to):

```sh
node release.mjs <repo> <patch|minor|major|x.y.z> [--dry-run] [--stage]
```

The quality gate is the target's own `prepublishOnly` script — npm's own
convention, zero config. Each repo declares its own gate combo there (e.g.
`"prepublishOnly": "npm test && npx tsc --noEmit"`); a target without the script
is refused, which is the desired strictness. The gate runs once, pre-bump, in
real runs and rehearsals alike: `npm publish <tgz>` does not re-run lifecycle
scripts, so the packed-once invariant holds. The gate is the only deliberate
quality gate — `npm pack` itself still runs the target's `prepare`/`prepack`,
which is mechanics, not a gate.

### The flow, in full

1. **Preflight** — cheapest refusals first, before any file is written:
   - the manifest's `version` must be strict `x.y.z`;
   - `CHANGELOG.md` must have a `## [Unreleased]` heading **with entries**. An
     empty `[Unreleased]` is a refusal, not a skip: a bump with nothing to say
     is not a release, and the sanctioned workaround is a housekeeping bullet;
   - every changelog entry must sit under an approved `###` section
     (`New Features`, `Breaking Changes`, `Added`, `Changed`, `Deprecated`,
     `Removed`, `Fixed`, `Security`), so any content parked above the first
     section (fenced or not), a section the grammar does not know, or a code
     fence that never closes is refused rather than published;
   - no `file:` dependency spec anywhere in the manifest's dependency sections
     (symlink-only co-development wiring is unresolvable for installers, and a
     tarball carrying one publishes broken);
   - an explicit `x.y.z` bump must be greater than the current version;
   - **pin mismatch:** when the target's `devDependencies` pin this tool at
     `github:…/node-repo-tooling#v<x>`, the running copy's version must equal it
     — a release driven by tooling other than the version the repo declares is
     exactly the provenance that matters. The check compares the `#v<x>` ref by
     exact string and only runs from an installed copy (its path sits under
     `node_modules`): a checkout run, or a target with no pin yet, skips
     silently — a check that cannot run should not emit a warning;
   - a `package-lock.json` must exist (the flow asserts the lock survives the
     bump), and the target must declare a `prepublishOnly` script — both are
     refused before any environment check;
   - the tree must be clean and on `main` (a dry-run only warns about the
     branch); a real run additionally requires local `main` to be `origin/main`
     (a stale checkout would publish stale code and only learn it at the final
     push, after publish), `npm whoami` (a stale token fails before any write),
     and the registry probes: `name@target` must not exist, the probe must not
     have failed (a silent probe failure would skip every latest-based gate),
     the local version must not be ahead of the registry's `latest` (a dangling
     release commit whose publish never happened), and the target must advance
     `latest`;
   - the `prepublishOnly` gate (both modes).
2. **Bump** — `npm version <bump> --ignore-scripts --no-git-tag-version`, with a
   drift assertion (`npm version` must produce exactly the probed target) and a
   lock check: `npm ci --dry-run` must succeed and the lock's root entry must
   carry the new version.
3. **Promote** — the `## [Unreleased]` body moves under
   `## [<version>] - <date>`, and a fresh empty `## [Unreleased]` is reinstated
   in the same rewrite (that is `promoteUnreleased`'s shape). The promoted bytes
   are then formatted (`prettier --write`, `markdownlint-cli2`) and asserted
   clean for both normalizer passes (`normalizeSections`, `tightenSpacing`
   return `null`) — a non-normal shape here is a hard refusal, since this is the
   last point where refusal is free: non-normal bytes must not reach the
   published artifact.
4. **Commit and tag** — manifest, lockfile and changelog committed as
   `release: <version>`, then tagged `v<version>`. A post-commit dirty check
   refuses when the pre-commit hook left changes in the tree (the committed
   bytes would diverge from the packed bytes) — the tag is created only after
   that check, so an aborted run never leaves a tag behind.
5. **Pack and assert** — `npm pack` into a fresh stage directory, packed exactly
   once; the tarball is asserted against the target's own `files` field (every
   entry covered), forbidden paths (`__tests__`, `tests`, `node_modules`,
   `tsconfig.json`), `CHANGELOG.md` presence, the promoted heading, and an empty
   reinstated `[Unreleased]`.
6. **Publish and push** — `npm publish <tgz>` (never a re-pack). A direct
   publish cannot prompt for a one-time password, so on a 2FA account it fails
   with `EOTP` — that is what `--stage` is for: the tarball goes through
   `npm stage publish` instead — never an OTP prompt, so automated runs work on
   accounts with 2FA in auth-and-writes mode; a human then runs
   `npm stage approve`. Then push `main` and the tag. Failure messages name the
   exact recovery commands (retrying the push, hand-publishing the staged
   tarball, or undoing the release commit with `git reset --hard HEAD~1` and
   `git tag -d v<version>`).

`--dry-run` performs no registry writes: it runs the same steps — including the
release commit and tag — then resets to the entry commit in a `finally` block,
deleting the tag it created. It skips only what a rehearsal has no business
touching: the main sync, `whoami`, and the registry probes. The stage directory
is kept for inspection; untracked build artifacts from the gate and pack steps
are not swept.

Zero runtime `dependencies` is load-bearing: installed as a git devDependency,
this package's own `devDependencies` are not installed, so the flow's formatting
and lint invocations (`npx --no-install prettier`,
`npx --no-install markdownlint-cli2`) work only because sync already gives the
target those devDependencies — a stale install fails loudly instead of fetching
a formatter from the registry. No shipped script may import a non-builtin — it
would run in the checkout and fail on an installed target.

Branch, tag shape, and registry assumptions (`main`, `v<version>`, public
registry) are fixed: if a target deviates, parameterize the script — do not fork
it.

## Installation and the bin

A consumer repo's entire tooling footprint is the configs sync writes plus one
git devDependency pinned to an exact tag:

```json
"node-repo-tooling": "github:coreyryanhanson/node-repo-tooling#v0.1.0"
```

The pin is written by humans —
`npm i -D github:coreyryanhanson/node-repo-tooling#v<version>` — which records
the manifest entry and resolves the exact commit into the lockfile in one step;
sync never touches `package-lock.json`. Upgrade and rollback are the same
command with a different tag. Never pin a branch or `main`: a floating
dependency executes whatever is pushed, and a semver range would resolve fresh
on each install, so two repos printing the same range can sit on different
commits. Exact tags only — the distributed CI caller holds itself to the same
rule by pinning a commit SHA.

The manifest carries no `prepare` script: npm runs `prepare` when installing git
dependencies, so a `prepare` here would execute inside npm's cached clone on
every consumer install — a quirk this repo opts out of. Developing this repo
itself: run `npx husky` once after cloning to activate the pre-commit hook.

A fresh machine bootstraps any repo without knowing where this checkout lives:

```sh
npx github:coreyryanhanson/node-repo-tooling#v<version> sync
```

Once the devDep is installed, invocation is identical everywhere —
`npx node-repo-tooling <subcommand>` from a shell, the bare
`node-repo-tooling <subcommand>` from `npm run` scripts (`npm run` puts
`node_modules/.bin` on PATH, so a missing install fails loudly where `npx` would
probe the registry):

```sh
npx node-repo-tooling sync [--check] [target]
npx node-repo-tooling release <repo> <patch|minor|major|x.y.z> [--dry-run] [--stage]
npx node-repo-tooling normalize-changelog [--sections] [--tighten] <files…>
```

One bin, three subcommands: `bin.mjs` dispatches each to its script as a child
process, never an import — the scripts gate their CLIs on being invoked
directly, so an imported `sync --check` would run nothing and exit 0, a false
green where the contract is exit 3 on drift. Spawning preserves the scripts'
guards, exit codes and flag handling untouched, and the scripts stay directly
runnable by path for development.

### What ships

Installed as a git dependency, the tools read every artifact from their own
install directory — and npm ships only what the `files` list in `package.json`
declares — so the pack list is a hard contract, asserted against
`npm pack --dry-run` by the selftest: the four tool configs (`.prettierrc.json`,
`.oxlintrc.json`, `.oxfmtrc.json`, `.markdownlint-cli2.jsonc`), `.pi-lens.json`,
`.husky/pre-commit`, `templates/ci-caller.yml`, and the scripts (`bin.mjs`,
`sync.mjs`, `release.mjs`, `normalize-changelog.mjs`), plus the always-included
`package.json`, `README.md` and `LICENSE`. `.gitignore` and `.prettierignore`
ship to no one — sync appends their required lines to targets instead — and
pack-time ignore rules are pinned in `.npmignore`, so `.gitignore` edits can
never silently change what the tarball carries.

### Releasing this repo

```sh
npm run selftest && npm version <patch|minor|major> && git push --follow-tags
```

`npm version` does not promote the changelog — and it refuses a dirty tree — so
before running it, insert the `## [<version>] - <date>` heading above
`## [Unreleased]` and commit that promotion on its own.

`npm version` tags the commit that carries the new version, so a pin's invariant
— the tag names the commit whose manifest declares that version — holds by
construction. CI re-checks it on every `v*` tag push: a hand-made or mistagged
tag fails loudly before any consumer pins it. The package stays `private: true`;
tags are the releases, resolved via the lockfile.

## Usage

The `node /path/to/sync.mjs` form below is for developing the tooling itself;
the standing mechanism for consumer repos is the git devDependency above.

1. Sync the configs into the target:

   ```sh
   node /path/to/node-repo-tooling/sync.mjs                 # target = cwd
   node /path/to/node-repo-tooling/sync.mjs /path/to/target # explicit target
   ```

2. `npm install` in the target.
3. Run one formatting pass: `npm run fmt && npm run fmt:md && npm run fmt:json`.
   An established repo is expected to be reformatted by the shared configs on
   first adoption; until that commit lands, its CI lint steps fail on style
   divergence alone.
4. Run the lint scripts once:
   `npm run lint && npm run lint:md && npm run lint:json`. Formatting fixes
   style only — content-level findings (broken fences, inline HTML, table column
   mismatches) survive every fmt pass and fail lint-staged at the first commit
   instead. Fixing them here keeps that commit from being reverted.
5. Commit the result.

The toolchain needs Node ≥ 22.22.1 (declared in `engines` here; targets keep
their own engine settings).

The target must be an existing npm repo inside a git checkout; anything else is
refused before a single file is written. To audit the fleet without writing, use
`--check`: it reports what would change and exits 3 when anything would, 0 when
in sync, and 1 on a refusal — drift and error are distinguishable without
grepping output. Warnings — repo-owned entries kept as designed, a pin overwrite
that crosses a semver major, or a hint to run `npm install` when a pin change
leaves `package-lock.json` stale — are informational and never fail the check,
so an audit greps for them separately.

```sh
node /path/to/node-repo-tooling/sync.mjs --check /path/to/target
while read -r repo; do
	output=$(node /path/to/node-repo-tooling/sync.mjs --check "$repo")
	status=$?
	case "$status" in 3) echo "$repo: needs sync";; 1) echo "$repo: ERRORED";; esac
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
     sync converges every repo. An overwrite that crosses a semver major
     relative to the target's existing range also emits a `warning:` — the
     overwrite still happens (the fleet runs one runner version by design), but
     the behavioral risk is visible in the audit instead of silent.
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
   `.github/workflows/ci.yml` when it has none, and **keeps the ref current**
   when a `uses:` line in the file calls this repo's reusable workflow: the
   caller pins a commit, so a stale ref is drift and that line is rewritten to
   the template's current ref. Sync owns the `uses:` line and nothing else — the
   rest of the file is the target's, including the `with:` inputs where
   repo-specific setup lives. Any other workflow is **kept with a warning** —
   hand-written CI is never overwritten — and other workflow files in the target
   are reported as a `note:` — information, not drift — since they run alongside
   `.github/workflows/ci.yml`; the note asks the target's owner to remove a
   workflow that only duplicates its lint/test jobs, because hand-written CI is
   never deleted by sync either.

The run is idempotent: a second run on an in-sync target changes nothing and
exits 0. The tooling repo's own `selftest` script is not given to targets. Tool
deps are the only devDependencies sync adds — including `vitest`, which is
pinned here so the whole fleet runs its tests on one runner version. TypeScript
remains a per-repo choice: this repo's tests are plain `.mjs`, so the tooling
itself never pulls it.

## Shared CI

The CI logic lives only in this repo, as a reusable workflow
(`.github/workflows/ci.yml`); synced repos hold just the thin caller from
`templates/ci-caller.yml`. The caller's ref is a **commit SHA**, not `main`: a
workflow referenced by branch would let any push here run unreviewed code inside
every calling repo's CI. Pinning it means a fleet-wide workflow fix ships when a
release is cut and sync runs again — the audit loop already reports it, since
`sync --check` exits 3 on a caller whose `uses:` ref differs from the
template's.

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
      uses: coreyryanhanson/node-repo-tooling/.github/workflows/ci.yml@<sha>
      with:
        test-setup: npx playwright install --with-deps chromium
  ```

- **Bumping the pin:** it is manual on purpose. Cut the release, then in
  `templates/ci-caller.yml` replace the SHA and its `# v<version>` comment with
  the new tag's commit (`git rev-parse v<version>`), commit, and run sync across
  the fleet. The bump lands after the tag, so the caller always references the
  previous release's commit — a one-release lag, by design. Everything else in
  the fleet propagates from tags without that bump. Automating it would mean the
  release script writing a fleet-wide workflow ref, where a bad bump is felt in
  every repo at once; keeping it a reviewed edit means a target can also choose
  when to take it.
- **Why not a tag:** a tag is a mutable ref, so `@v<x.y.z>` is still an unpinned
  `uses` as far as zizmor's default policy goes — the same reason every action
  in this repo's workflow is SHA-pinned with its version in a comment.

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

The `__tests__/` suite is the authoritative list of pinned behaviors.
