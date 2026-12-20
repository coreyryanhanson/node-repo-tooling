#!/usr/bin/env node
/**
 * Release script: bumps the target repo's package, promotes the changelog's
 * ## [Unreleased] to a released section, packs the exact verified bytes and
 * publishes them.
 *
 * Usage: node release.mjs <repo> <patch|minor|major|x.y.z> [--dry-run] [--stage]
 *
 * The full flow, the refusal list and the design rationale live in
 * README.md ("The release script" → "The flow, in full").
 *
 * Invariants the code cannot show: the tarball is packed once and the staged
 * bytes are what gets published (never re-packed); the release commit is
 * created before the pack, so the published tarball is provably HEAD's bytes
 * (the `release: <version>` commit and its `v<version>` tag are the durable
 * record); --dry-run performs no registry writes: it runs the same steps —
 * including the commit and tag — then resets to the entry commit in a finally
 * block. Untracked build artifacts from the gate and pack steps are not swept.
 */

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	findUnreleased,
	hasUnreleasedEntries,
	normalizeSections,
	promoteUnreleased,
	readChangelog,
	sectionProblems,
	tightenSpacing,
	writeChangelog,
} from "./normalize-changelog.mjs";

const BUMP_TYPES = new Set(["major", "minor", "patch"]);
const USAGE =
	"Usage: node release.mjs <repo> <patch|minor|major|x.y.z> [--dry-run] [--stage]";

const MANIFEST = "package.json";
const CHANGELOG_PATH = "CHANGELOG.md";
const TOOL_NAME = "node-repo-tooling";
// The files a release writes: committed together, compared for hook drift, and
// the set the mid-run recovery hint reverts.
const RELEASE_PATHS = [MANIFEST, "package-lock.json", CHANGELOG_PATH];

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

/** Refuse: the message surfaces via the top-level handler; exit code 1. */
function fail(message) {
	throw new Error(message);
}

function run(cmd, args) {
	console.log(`$ ${cmd} ${args.join(" ")}`);
	const res = spawnSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
	if (res.status !== 0) {
		throw new Error(
			`Command failed (exit ${res.status}): ${cmd} ${args.join(" ")}`,
		);
	}
}

function capture(cmd, args) {
	const res = spawnSync(cmd, args, { encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(
			`Command failed (exit ${res.status}): ${cmd} ${args.join(" ")}\n${res.stderr ?? ""}`,
		);
	}
	return res.stdout ?? "";
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf-8"));
}

// ---------------------------------------------------------------------------
// Pure vocabulary
// ---------------------------------------------------------------------------

/** Strict x.y.z semver: the only version shape the release tooling accepts. */
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** The target version `npm version <bump>` computes from `current`. */
export function bumpVersion(current, bump) {
	const [major, minor, patch] = current.split(".").map(Number);
	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

/** Numeric semver comparison: negative when a < b, positive when a > b, 0 when equal. */
export function compareVersions(a, b) {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const diff = left[i] - right[i];
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * files[] entries a tarball member list does not cover. Members carry the
 * `package/` prefix, which is stripped before matching. `!`-prefixed
 * negations are skipped (npm applies them best-effort; the exclusions they
 * stand for are asserted positively via findForbiddenMembers instead).
 * A directory entry (with or without a trailing `/`) needs at least one
 * member under it; a file entry must appear verbatim.
 */
export function missingFilesEntries(members, files) {
	const stripped = members.map((m) => m.replace(/^package\//, ""));
	const missing = [];
	for (const entry of files) {
		if (entry.startsWith("!")) continue;
		const dir = entry.endsWith("/") ? entry : `${entry}/`;
		const covered =
			stripped.includes(entry) || stripped.some((m) => m.startsWith(dir));
		if (!covered) missing.push(entry);
	}
	return missing;
}

// ---------------------------------------------------------------------------
// Git preflight gates and registry probes
// ---------------------------------------------------------------------------

/** The authenticated npm account; a stale token fails here, before any write. */
function whoami() {
	try {
		return capture("npm", ["whoami"]).trim();
	} catch (err) {
		fail(
			`Refusing: npm whoami failed — run \`npm login\` and retry.\n${err.message}`,
		);
	}
}

function assertCleanTree() {
	const dirty = capture("git", ["status", "--porcelain"]);
	if (dirty.trim()) {
		fail(
			"Refusing: uncommitted changes detected. Commit, stash or ignore them first.\n" +
				dirty,
		);
	}
}

function assertOnMain(dryRun) {
	const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
	if (branch !== "main") {
		if (!dryRun) {
			fail(`Refusing: releases run on main, not '${branch}'.`);
		}
		console.warn(
			`[dry-run] Warning: not on main ('${branch}'); the real run refuses.`,
		);
	}
}

// A stale checkout would publish stale code and only learn it at the final
// push, after npm publish; real runs therefore refuse a main that is not
// origin/main.
function assertMainSynced() {
	run("git", ["fetch", "--quiet", "origin", "main"]);
	const head = capture("git", ["rev-parse", "HEAD"]).trim();
	const originMain = capture("git", ["rev-parse", "origin/main"]).trim();
	if (head !== originMain) {
		fail("Refusing: local main is not origin/main; pull (or push) first.");
	}
}

/**
 * The version currently under the `latest` dist-tag: `{ latest }`, with
 * `latest` undefined when the package has no releases yet (E404), or
 * `{ error }` when the lookup fails for another reason — a silent failure
 * here would skip every latest-based gate.
 */
function registryLatest(name) {
	const res = spawnSync("npm", ["view", name, "version"], {
		encoding: "utf-8",
	});
	const detail = `${res.stderr ?? ""}${res.stdout ?? ""}`;
	if (res.status === 0) {
		const latest = res.stdout.trim() || undefined;
		// A non-x.y.z latest (e.g. a prerelease under the latest dist-tag) would
		// make compareVersions return NaN and silently skip both latest gates.
		if (latest !== undefined && !SEMVER_RE.test(latest)) {
			return { error: `registry 'latest' is not x.y.z: ${latest}` };
		}
		return { latest };
	}
	if (/\bcode E404\b/.test(detail)) return { latest: undefined };
	return { error: detail.trim().split("\n").slice(0, 5).join("\n") };
}

/**
 * The registry-probe verdict for `name@version`: `{ published: true }` when
 * npm has it, `{ published: false, latest }` on E404 (the version is absent —
 * safe to publish; `latest` lets preflight refuse a release that would not
 * advance the latest dist-tag), `{ error }` on anything else (stale token,
 * degraded network) so a late EPUBLISHCONFLICT becomes a preflight refusal
 * instead.
 */
function registryProbe(name, version) {
	const res = spawnSync("npm", ["view", `${name}@${version}`, "version"], {
		encoding: "utf-8",
	});
	const detail = `${res.stderr ?? ""}${res.stdout ?? ""}`;
	if (res.status === 0) return { published: true };
	if (/\bcode E404\b/.test(detail)) {
		const latest = registryLatest(name);
		if (latest.error !== undefined) return { error: latest.error };
		return { published: false, latest: latest.latest };
	}
	return { error: detail.trim().split("\n").slice(0, 5).join("\n") };
}

// ---------------------------------------------------------------------------
// Dependency refusals
// ---------------------------------------------------------------------------

/**
 * Dependency specs using file: — symlink-only co-development wiring that
 * installers cannot resolve and a tarball carrying it publishes broken.
 */
function findFileDeps(manifest) {
	const sections = [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	];
	const hits = [];
	for (const section of sections) {
		for (const [dep, spec] of Object.entries(manifest[section] ?? {})) {
			if (typeof spec === "string" && spec.startsWith("file:")) {
				hits.push(`${section}: ${dep} -> ${spec}`);
			}
		}
	}
	return hits;
}

/**
 * When the target pins this tool as a git devDependency, the running copy's
 * version must match the pin: a release driven by tooling other than the
 * version the repo declares is exactly the provenance that matters. The ref
 * is compared by exact string. The check is only meaningful for an installed
 * copy — a checkout has no release version to honor — so a checkout run, or a
 * target with no pin yet, skips silently: a check that cannot run should not
 * emit a warning.
 */
function assertToolPin(manifest) {
	const here = fileURLToPath(import.meta.url);
	if (!here.split(sep).includes("node_modules")) return;
	const ownPackage = fileURLToPath(new URL("package.json", import.meta.url));
	const ownVersion = JSON.parse(readFileSync(ownPackage, "utf-8")).version;
	for (const [dep, spec] of Object.entries(manifest.devDependencies ?? {})) {
		if (dep !== TOOL_NAME || !spec.startsWith("github:")) continue;
		const hash = spec.indexOf("#");
		if (hash === -1) continue;
		const ref = spec.slice(hash + 1);
		if (ref !== `v${ownVersion}`) {
			fail(
				`Refusing: the target pins ${TOOL_NAME} at ${ref}, but this is ` +
					`v${ownVersion}. Run the pinned version (or upgrade the pin with ` +
					`\`npm i -D github:…/${TOOL_NAME}#v${ownVersion}\` first) so the ` +
					`releasing tool is the one the repo declares.`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Tarball assertions and pack/publish helpers
// ---------------------------------------------------------------------------

// No forbidden path may appear inside a packed package. Tarball members are
// checked per path segment; the exclusions stand for what npm's files[]
// negations cover only best-effort, so they are asserted positively here.
const FORBIDDEN_SEGMENTS = new Set(["__tests__", "tests", "node_modules"]);
const FORBIDDEN_NAMES = new Set(["tsconfig.json"]);

function tarballMembers(tgz) {
	return capture("tar", ["-tzf", tgz])
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Tarball members (after stripping the `package/` prefix) carrying forbidden paths. */
export function findForbiddenMembers(members) {
	const forbidden = [];
	for (const member of members) {
		const path = member.replace(/^package\//, "");
		const segments = path.split("/");
		const last = segments[segments.length - 1];
		const bad =
			segments.some((s) => FORBIDDEN_SEGMENTS.has(s)) ||
			FORBIDDEN_NAMES.has(last);
		if (bad) forbidden.push(path);
	}
	return forbidden;
}

/**
 * The tarball-basics assertions the releaser shares: files[] coverage and
 * no forbidden member. Caller-specific assertions (the promoted-heading
 * check) stay with the caller.
 */
function assertTarballBasics(members, files) {
	const missing = missingFilesEntries(members, files);
	if (missing.length > 0) {
		throw new Error(
			`Tarball is missing files[] entries: ${missing.join(", ")}.`,
		);
	}
	const forbidden = findForbiddenMembers(members);
	if (forbidden.length > 0) {
		throw new Error(
			`Tarball contains forbidden paths: ${forbidden.join(", ")}.`,
		);
	}
}

/**
 * Pack the target into a fresh stage directory. --json reports the tarball's
 * actual filename, so scoped names cannot break the path. Returns the stage
 * dir, the tarball path and its member list.
 */
function packToStage() {
	const stage = mkdtempSync(join(tmpdir(), "release-stage-"));
	const packed = JSON.parse(
		capture("npm", ["pack", "--json", "--pack-destination", stage]),
	);
	const tgz = join(stage, packed[0].filename);
	return { stage, tgz, members: tarballMembers(tgz) };
}

/**
 * Publish (or, with `stage`, submit to npm's staging area) the packed tarball,
 * then push the release commit and its tag. Returns "released" or "staged" so
 * the caller can print its final summary. With `stage`, the tarball goes
 * through `npm stage publish` — never an OTP prompt — and publishing happens
 * when a human runs `npm stage approve`.
 */
function publishAndPush(tgz, { stage = false, tag } = {}) {
	console.log(
		stage ? "\nStaging the tarball..." : "\nPublishing the tarball...",
	);
	publishTarball(tgz, { stage });
	console.log("\nPushing the release commit...");
	try {
		run("git", ["push", "origin", "main"]);
		if (tag !== undefined) run("git", ["push", "origin", tag]);
	} catch (err) {
		console.error(
			(stage ? "Staging" : "Publishing") +
				" succeeded but the push failed; retry `git push origin main`" +
				(tag === undefined ? "" : ` and \`git push origin ${tag}\``) +
				", or if it was rejected as non-fast-forward, " +
				"`git pull --rebase origin main && git push origin main`.",
		);
		throw err;
	}
	return stage ? "staged" : "released";
}

/** Publish or stage a tarball. */
function publishTarball(tgz, { stage = false } = {}) {
	try {
		// no --access flag: each target's publishConfig.access decides
		run("npm", stage ? ["stage", "publish", tgz] : ["publish", tgz]);
	} catch (err) {
		console.error(
			stage
				? `Staging failed; the release commit already exists. Either stage the ` +
						`tarball by hand (\`npm stage publish ${tgz}\`), reject ` +
						`any partial stage with \`npm stage reject <stage-id>\`, or undo the ` +
						`commit with \`git reset --hard HEAD~1\`.`
				: `Publish failed; the release commit already exists. Either publish the ` +
						`staged tarball by hand (\`npm publish ${tgz}\`) or undo ` +
						`the commit with \`git reset --hard HEAD~1\`.`,
		);
		throw err;
	}
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const dryRun = argv.includes("--dry-run");
	const stage = argv.includes("--stage");
	const positional = argv.filter((a) => a !== "--dry-run" && a !== "--stage");
	if (positional.length !== 2) {
		fail(`${USAGE}\nA release needs a target repo and a bump.`);
	}
	const [repo, bump] = positional;
	if (!BUMP_TYPES.has(bump) && !SEMVER_RE.test(bump)) {
		fail(`Invalid bump '${bump}'.\n${USAGE}`);
	}
	return { repo, bump, dryRun, stage };
}

function preflight({ bump, dryRun }) {
	console.log(
		`node ${process.version} / npm ${capture("npm", ["--version"]).trim()}`,
	);

	const manifest = readJson(MANIFEST);
	const { name, version } = manifest;
	if (!SEMVER_RE.test(version)) {
		fail(
			`Refusing: ${MANIFEST} version '${version}' is not x.y.z; ` +
				`fix the manifest before releasing.`,
		);
	}

	// Cheapest refusals first: arguments and worktree only, no slow gates.
	const changelog = readChangelog(CHANGELOG_PATH);
	if (findUnreleased(changelog) === null) {
		fail(`Refusing: ${CHANGELOG_PATH} has no ## [Unreleased] heading.`);
	}
	if (!hasUnreleasedEntries(changelog)) {
		fail(
			`Refusing: ${CHANGELOG_PATH} ## [Unreleased] has no entries.\n` +
				"A bump with nothing to say is not a release; add a housekeeping bullet if needed.",
		);
	}

	// Shape is checked on the untouched source, before the bump or promotion
	// can dirty the tree: an authoring problem is fixed and committed, not
	// untangled mid-release. Promotion and the formatter both preserve shape
	// (the latter pinned by test), so a normal source reaches the commit normal.
	const sectionIssues = sectionProblems(changelog);
	if (sectionIssues.length > 0) {
		fail(
			`Refusing: ${CHANGELOG_PATH} puts content outside an approved ### ` +
				`section.\n${sectionIssues.join("\n")}`,
		);
	}
	if (
		normalizeSections(changelog) !== null ||
		tightenSpacing(changelog) !== null
	) {
		fail(
			`Refusing: ${CHANGELOG_PATH} is not in normalized shape (canonical ` +
				`section order, tight bullet runs). Run ` +
				`\`npx node-repo-tooling normalize-changelog --sections --tighten ${CHANGELOG_PATH}\` ` +
				`and commit, then retry.`,
		);
	}

	const fileDeps = findFileDeps(manifest);
	if (fileDeps.length > 0) {
		fail(
			`Refusing: file: dependencies are unresolvable for installers and a ` +
				`tarball carrying one publishes broken.\n${fileDeps.join("\n")}`,
		);
	}
	if (!existsSync("package-lock.json")) {
		fail(
			`Refusing: no package-lock.json; the release flow asserts the lock ` +
				`survives the bump. Commit a lockfile first.`,
		);
	}
	// The gate is the target's declared combo; a target without the script is
	// refused. The run itself happens below, once, pre-bump, after the
	// environment checks.
	if (manifest.scripts?.prepublishOnly === undefined) {
		fail(
			`Refusing: ${MANIFEST} declares no prepublishOnly script. The release ` +
				`gate is the target's own combo — declare it (e.g. ` +
				`"prepublishOnly": "npm test && npx tsc --noEmit") first.`,
		);
	}

	const target = BUMP_TYPES.has(bump) ? bumpVersion(version, bump) : bump;
	if (SEMVER_RE.test(bump) && compareVersions(bump, version) <= 0) {
		fail(
			`Refusing: explicit version ${bump} must be greater than the current version ${version}.`,
		);
	}
	console.log(`${name}: ${version} → ${target}${dryRun ? " (dry-run)" : ""}`);

	assertToolPin(manifest);

	// Environment checks.
	assertCleanTree();
	assertOnMain(dryRun);

	if (dryRun) {
		// A rehearsal never publishes, so it has no business touching the
		// registry: no main sync, no whoami, no version probe.
		console.log(
			"[dry-run] Rehearsal: skipping the main sync, whoami and the registry probe.",
		);
	} else {
		assertMainSynced();

		console.log(`Registry account: ${whoami()}`);

		const probe = registryProbe(name, target);
		if (probe.published) {
			fail(
				`Refusing: ${name}@${target} is already on the registry (EPUBLISHCONFLICT).`,
			);
		}
		if (probe.error !== undefined) {
			fail(
				`Refusing: registry probe for ${name}@${target} failed; refusing to guess.\n${probe.error}`,
			);
		}
		// A dangling release commit (its publish failed and the operator moved
		// on) leaves the local version ahead of the registry; releasing past it
		// would ship a changelog history claiming a version that never existed.
		if (
			probe.latest !== undefined &&
			compareVersions(version, probe.latest) > 0
		) {
			fail(
				`Refusing: local ${name} is at ${version} but the registry's 'latest' is ${probe.latest}; ` +
					`an earlier release commit never published. Undo it (revert or reset) or publish ` +
					`that version's tarball by hand, then retry.`,
			);
		}
		if (
			probe.latest !== undefined &&
			compareVersions(target, probe.latest) <= 0
		) {
			fail(
				`Refusing: ${name}@${target} would not advance 'latest' (registry is at ${probe.latest}); pass a greater explicit version.`,
			);
		}
	}

	// The gate runs in real runs and rehearsals alike, once, pre-bump.
	console.log("Running the target's prepublishOnly gate...");
	run("npm", ["run", "prepublishOnly"]);
	// The gate may leave unignored artifacts (coverage, tsbuildinfo, dist).
	// Refuse here, pre-bump, while refusal costs nothing.
	assertCleanTree();

	return { target, name };
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function bumpAndAssertLock(bump, target) {
	console.log("\nBumping version...");
	run("npm", ["version", bump, "--ignore-scripts", "--no-git-tag-version"]);
	const version = readJson(MANIFEST).version;
	if (version !== target) {
		throw new Error(
			`Version drift: npm version produced ${version}, but preflight probed ${target}.`,
		);
	}

	console.log("\nAsserting the lock survived the bump...");
	run("npm", [
		"ci",
		"--dry-run",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
	]);
	const lockEntry = readJson("package-lock.json").packages?.[""]?.version;
	if (lockEntry !== version) {
		throw new Error(
			`Lock/workspace version drift: package-lock.json has ${lockEntry ?? "no entry"}, ` +
				`package.json has ${version}.`,
		);
	}
	console.log(`  Lock entry for the root package is ${version}`);
	return version;
}

function promoteAndFormat(changelogPath, version, date) {
	console.log("\nPromoting ## [Unreleased]...");
	const promoted = promoteUnreleased(
		readChangelog(changelogPath),
		version,
		date,
	);
	if (promoted === null) {
		throw new Error(
			`Refusing: no ## [Unreleased] heading in ${changelogPath}.`,
		);
	}
	writeChangelog(changelogPath, promoted);

	console.log("Formatting and linting the release bytes...");
	// --no-install: a stale target install must fail loudly, not fetch the
	// latest formatter from the registry and reshape the published bytes.
	run("npx", ["--no-install", "prettier", "--write", MANIFEST, changelogPath]);
	run("npx", ["--no-install", "markdownlint-cli2", changelogPath]);

	// Preflight already refused a non-normal source and promotion preserves
	// shape, so a pass firing here means the formatter's rewrite broke shape.
	// Refuse pre-commit: non-normal bytes must not reach the published
	// artifact, and this is the last point where refusal is free.
	const lines = readChangelog(changelogPath);
	if (normalizeSections(lines) !== null || tightenSpacing(lines) !== null) {
		throw new Error(
			`Refusing: the formatter's rewrite left ${changelogPath} out of normalized ` +
				`shape. Revert the working tree, run \`npx node-repo-tooling normalize-changelog ` +
				`--sections --tighten ${changelogPath}\`, commit, then retry.`,
		);
	}
}

function packAndAssert(version, date) {
	console.log("\nPacking into a fresh stage directory...");
	const { stage, tgz, members } = packToStage();
	// npm pack runs the target's prepare/prepack scripts, which can rewrite
	// tracked files — the tarball must stay HEAD's bytes. Tracked files only:
	// untracked build output from the pack is expected and not swept.
	const drift = capture("git", [
		"status",
		"--porcelain",
		"--untracked-files=no",
	]);
	if (drift.trim()) {
		throw new Error(
			"npm pack's lifecycle scripts changed tracked files, so the packed bytes would " +
				"diverge from HEAD. Undo the release commit and its tag with " +
				`\`git tag -d v${version} && git reset --hard HEAD~1\`, fix the scripts, ` +
				"then retry.\n" +
				drift,
		);
	}

	const files = readJson(MANIFEST).files ?? [];
	assertTarballBasics(members, files);

	if (!members.includes("package/CHANGELOG.md")) {
		throw new Error(
			`Tarball does not contain CHANGELOG.md; add it to ${MANIFEST} files.`,
		);
	}
	const packedChangelog = capture("tar", [
		"-xzf",
		tgz,
		"-O",
		"package/CHANGELOG.md",
	]);
	const packedHeading = `## [${version}] - ${date}`;
	if (!packedChangelog.includes(packedHeading)) {
		throw new Error(
			`Tarball changelog is missing the promoted heading '${packedHeading}'.`,
		);
	}
	const packedUnreleased = findUnreleased(packedChangelog.split("\n"));
	if (
		packedUnreleased === null ||
		packedUnreleased.some((line) => line.trim() !== "")
	) {
		throw new Error(
			"Tarball changelog's ## [Unreleased] is missing or not empty.",
		);
	}

	console.log(`\nStaged tarball: ${tgz}`);
	console.log("Tarball contents:");
	for (const member of members) console.log(`  ${member}`);
	console.log(`Inspect: cd $(mktemp -d) && npm install ${tgz}`);
	return { stage, tgz };
}

function commit(version) {
	console.log("\nCommitting and tagging...");
	run("git", ["add", ...RELEASE_PATHS]);
	run("git", ["commit", "-m", `release: ${version}`]);
	// Scoped to the release paths: unrelated artifacts the gate wrote are
	// already refused pre-bump, so only the committed bytes matter here.
	const dirty = capture("git", [
		"status",
		"--porcelain",
		"--",
		...RELEASE_PATHS,
	]);
	if (dirty.trim()) {
		throw new Error(
			"The pre-commit hook left changes in the release files; the committed bytes would " +
				"diverge from the packed bytes. Undo the commit with " +
				"`git reset --hard HEAD~1`, fix the hook, then retry.\n" +
				dirty,
		);
	}
	// Tag last: a dry-run's revert deletes the tag iff commit() returned, so
	// the tag must not exist while this function can still throw.
	run("git", ["tag", `v${version}`]);
}

/**
 * The release sequence — bump, promote, commit+tag, pack — as one copy shared
 * by the rehearsal and the real run, so the two cannot drift. In a dry-run,
 * any failure reverts to the entry commit in a finally (the stage directory
 * is kept for inspection). Returns { version, stage, tgz }; the caller
 * publishes unless dry-run.
 */
function steps({ bump, target, date, dryRun }) {
	const entry = dryRun ? capture("git", ["rev-parse", "HEAD"]).trim() : null;
	// True iff commit() returned, tag included: the dirty-check can throw after
	// `git commit` but before the tag, and the revert must not touch a tag
	// this run did not create.
	let committed = false;
	let version = null;
	try {
		version = bumpAndAssertLock(bump, target);
		promoteAndFormat(CHANGELOG_PATH, version, date);
		commit(version);
		committed = true;
		return { version, ...packAndAssert(version, date) };
	} catch (err) {
		// packAndAssert only runs after the commit, so in a real run a failure
		// past `committed` leaves the commit and tag in place for manual undo.
		if (!dryRun && committed) {
			console.error(
				"Packing or tarball assertions failed after the release commit; undo " +
					"it with `git reset --hard HEAD~1` (and delete the tag with " +
					"`git tag -d v" +
					version +
					"`), fix and retry.",
			);
		}
		throw err;
	} finally {
		if (dryRun) {
			console.log("\n[dry-run] Reverting to the entry commit...");
			run("git", ["reset", "--hard", entry]);
			if (committed) run("git", ["tag", "-d", `v${version}`]);
			console.log(
				"[dry-run] Tree restored; the stage directory above is kept for inspection.",
			);
		}
	}
}

function main(argv) {
	const { repo, bump, dryRun, stage } = parseArgs(argv);
	// One chdir at entry: every helper below reads relative paths, which keeps
	// the step code identical no matter where the target sits.
	process.chdir(realpathSync(repo));
	const { target, name } = preflight({ bump, dryRun });
	const date = new Date().toISOString().split("T")[0];

	if (dryRun) {
		console.log(
			"\n[dry-run] Any failure below reverts to the entry commit automatically.",
		);
		steps({ bump, target, date, dryRun });
		return;
	}

	console.log(
		`\nIf anything below fails mid-run, revert with:\n  git checkout -- ${RELEASE_PATHS.join(" ")}`,
	);
	const {
		version,
		stage: stageDir,
		tgz,
	} = steps({
		bump,
		target,
		date,
		dryRun,
	});
	const outcome = publishAndPush(tgz, { stage, tag: `v${version}` });
	rmSync(stageDir, { recursive: true, force: true });
	if (outcome === "staged") {
		console.log(
			`\n=== Staged ${name}@${version}; approve by hand with ` +
				`\`npm stage list ${name}\` then ` +
				`\`npm stage approve <stage-id>\` (prompts for 2FA) ===`,
		);
	} else {
		console.log(`\n=== Released ${name}@${version} ===`);
	}
}

// argv[1] keeps the path as typed (possibly through symlinks); realpath it
// so a shim like ~/bin/release is still recognized as an invocation
const invokedDirectly =
	process.argv[1] !== undefined &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	try {
		main(process.argv.slice(2));
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}
