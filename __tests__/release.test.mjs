/**
 * Tests for release.mjs, run as a child process against scratch git repos.
 * The suite pins the refusal contract (empty [Unreleased], content outside an
 * approved ### section, non-normal changelog shape, file: dependency, missing
 * prepublishOnly gate, a gate that
 * leaves unignored artifacts), the dry-run rehearsal (promote, commit, tag,
 * pack, then revert byte-identical to the entry commit), and the mid-flow abort
 * guarantee. The real-run path is covered with a stub `npm` on PATH answering
 * whoami, the registry probes and publish, and real git against a local bare
 * remote; every other npm subcommand delegates to the real npm. A stub `npx`
 * can make the formatter reshape the promoted changelog, exercising the
 * post-format shape refusal.
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, afterAll, describe, it } from "vitest";
import assert from "node:assert/strict";

const RELEASE = fileURLToPath(new URL("../release.mjs", import.meta.url));
const TOOLING_BIN = fileURLToPath(
	new URL("../node_modules/.bin", import.meta.url),
);

// The flow formats the promoted bytes with the target's own devDependencies
// (prettier, markdownlint-cli2). The scratch repo has none installed, so the
// fixtures symlink this repo's binaries into its node_modules/.bin — the
// resolution npx performs in a real sync-managed target.
const FLOW_BINS = ["prettier", "markdownlint-cli2"];

const CHANGELOG = `# Changelog

## [Unreleased]

### Fixed

- Something worth shipping.

## [0.1.0] - 2025-01-01

### Added

- Initial release.
`;

// A blank run between consecutive bullets is drift tightenSpacing fixes; the
// preflight shape check must refuse it before anything is mutated.
const DRIFTED_CHANGELOG = CHANGELOG.replace(
	"- Something worth shipping.",
	"- Something worth shipping.\n\n- Another bullet.",
);

// Prose above the first ### section sits outside any section, so the release
// refuses before it can promote or commit anything.
const SECTIONLESS_CHANGELOG = CHANGELOG.replace(
	"### Fixed\n\n",
	"First release.\n\n### Fixed\n\n",
);

const LOCK = {
	name: "stub-pkg",
	version: "0.1.0",
	lockfileVersion: 3,
	requires: true,
	packages: { "": { name: "stub-pkg", version: "0.1.0" } },
};

function makeScratch({ manifest = {}, changelog = CHANGELOG } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "release-test-"));
	const binDir = join(dir, "node_modules", ".bin");
	mkdirSync(binDir, { recursive: true });
	for (const bin of FLOW_BINS)
		symlinkSync(join(TOOLING_BIN, bin), join(binDir, bin));
	const packageJson = {
		name: "stub-pkg",
		version: "0.1.0",
		files: ["CHANGELOG.md"],
		scripts: { prepublishOnly: "node -e \"console.log('gate ok')\"" },
		...manifest,
	};
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify(packageJson, null, 2),
	);
	writeFileSync(join(dir, "package-lock.json"), JSON.stringify(LOCK, null, 2));
	writeFileSync(join(dir, "CHANGELOG.md"), changelog);
	writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "test"]);
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

function git(dir, args) {
	const res = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	}
	return res.stdout ?? "";
}

function runRelease(dir, extraArgs = [], env) {
	return spawnSync(process.execPath, [RELEASE, ".", "patch", ...extraArgs], {
		cwd: dir,
		encoding: "utf-8",
		...(env ? { env } : {}),
	});
}

// The entry state a dry-run must restore exactly: HEAD, the working tree, and
// the tag namespace.
function snapshot(dir) {
	return {
		head: git(dir, ["rev-parse", "HEAD"]).trim(),
		status: git(dir, ["status", "--porcelain"]),
		tags: git(dir, ["tag"]).trim(),
		files: ["package.json", "package-lock.json", "CHANGELOG.md"].map((f) =>
			readFileSync(join(dir, f)),
		),
	};
}

function assertSnapshotRestored(dir, before, message) {
	const after = snapshot(dir);
	assert.equal(after.head, before.head, message);
	assert.equal(after.status, "", message);
	assert.equal(after.tags, before.tags, message);
	for (let i = 0; i < before.files.length; i++) {
		assert.ok(before.files[i].equals(after.files[i]), `${message} (file ${i})`);
	}
}

describe("release script", () => {
	let scratch;

	afterEach(() => {
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	});

	it(
		"dry-run promotes, commits, tags, packs, and reverts byte-identical",
		{ timeout: 120_000 },
		() => {
			scratch = makeScratch();
			const before = snapshot(scratch);
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(
				res.status,
				0,
				`expected success:\n${res.stdout}\n${res.stderr}`,
			);
			for (const marker of [
				"Promoting ## [Unreleased]",
				"Committing and tagging",
				"Staged tarball:",
				"Reverting to the entry commit",
			]) {
				assert.ok(res.stdout.includes(marker), `missing '${marker}'`);
			}
			assertSnapshotRestored(
				scratch,
				before,
				"dry-run must restore entry state",
			);
		},
	);

	it("refuses a changelog with content outside an approved ### section", () => {
		scratch = makeScratch({ changelog: SECTIONLESS_CHANGELOG });
		const before = snapshot(scratch);
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("outside an approved ### section"));
		assert.ok(res.stderr.includes("First release."));
		assertSnapshotRestored(
			scratch,
			before,
			"preflight refusal must leave the tree untouched",
		);
	});

	it("refuses a changelog not in normalized shape before mutating anything", () => {
		scratch = makeScratch({ changelog: DRIFTED_CHANGELOG });
		const before = snapshot(scratch);
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("normalized shape"));
		assert.ok(
			res.stderr.includes("normalize-changelog --sections --tighten"),
			"refusal names the one-command fix",
		);
		assertSnapshotRestored(
			scratch,
			before,
			"preflight refusal must leave the tree untouched",
		);
	});

	it(
		"a failing prepublishOnly gate refuses with exit 1",
		{ timeout: 120_000 },
		() => {
			scratch = makeScratch({
				manifest: {
					scripts: { prepublishOnly: 'node -e "process.exit(1)"' },
				},
			});
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("prepublishOnly"));
		},
	);

	it(
		"a gate that leaves unignored artifacts refuses pre-bump",
		{ timeout: 120_000 },
		() => {
			// The artifact is not gitignored, so a whole-tree check after the
			// commit would abort mid-release and blame the hook. The re-check
			// right after the gate must refuse before anything is mutated.
			scratch = makeScratch({
				manifest: {
					scripts: {
						prepublishOnly:
							"node -e \"require('node:fs').writeFileSync('coverage.out', 'x')\"",
					},
				},
			});
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("uncommitted changes"));
			assert.equal(
				git(scratch, ["rev-list", "--count", "HEAD"]).trim(),
				"1",
				"no release commit exists",
			);
		},
	);

	it(
		"dry-run aborting after the release commit still reverts byte-identical",
		{ timeout: 120_000 },
		() => {
			// files: [] keeps CHANGELOG.md out of the tarball, so the pack
			// assertions fail after the commit and tag exist — the revert
			// must undo both.
			scratch = makeScratch({ manifest: { files: [] } });
			const before = snapshot(scratch);
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(res.status, 1);
			assert.ok(
				res.stdout.includes("Reverting to the entry commit") ||
					res.stderr.includes("Reverting to the entry commit"),
			);
			assertSnapshotRestored(scratch, before, "post-commit abort must revert");
		},
	);

	it(
		"dry-run with a pre-commit hook that leaves changes leaves no tag",
		{ timeout: 120_000 },
		() => {
			// The hook dirties the tree after the commit, so commit()'s dirty
			// check throws — before the tag is created. The revert must still
			// restore the entry state exactly.
			scratch = makeScratch();
			const hooks = join(scratch, "hooks");
			mkdirSync(hooks);
			writeFileSync(
				join(hooks, "pre-commit"),
				"#!/bin/sh\necho '# hook noise' >> package.json\n",
			);
			chmodSync(join(hooks, "pre-commit"), 0o755);
			git(scratch, ["add", "-A"]);
			git(scratch, ["commit", "-qm", "hook"]);
			// configure after the fixture commit — the hook itself would dirty
			// the tree it commits
			git(scratch, ["config", "core.hooksPath", "hooks"]);
			const before = snapshot(scratch);
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("pre-commit hook left changes"));
			assertSnapshotRestored(scratch, before, "hook abort must leave no tag");
		},
	);

	it("refuses an empty [Unreleased] section", { timeout: 60_000 }, () => {
		scratch = makeScratch({
			changelog: CHANGELOG.replace(
				"### Fixed\n\n- Something worth shipping.\n\n",
				"",
			),
		});
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("## [Unreleased] has no entries"));
		assert.ok(res.stderr.includes("nothing to say"));
	});

	it("refuses a heading-only [Unreleased] section", { timeout: 60_000 }, () => {
		scratch = makeScratch({
			changelog: CHANGELOG.replace(
				"### Fixed\n\n- Something worth shipping.\n\n",
				"### Fixed\n\n",
			),
		});
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("## [Unreleased] has no entries"));
		assert.ok(res.stderr.includes("nothing to say"));
	});

	it("refuses a missing [Unreleased] heading", { timeout: 60_000 }, () => {
		scratch = makeScratch({
			changelog: CHANGELOG.replace(
				"## [Unreleased]\n\n### Fixed\n\n- Something worth shipping.\n\n",
				"",
			),
		});
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("no ## [Unreleased] heading"));
	});

	it("refuses a file: dependency", { timeout: 60_000 }, () => {
		scratch = makeScratch({
			manifest: { dependencies: { sibling: "file:../sibling" } },
		});
		const res = runRelease(scratch, ["--dry-run"]);
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("file:"));
		assert.ok(res.stderr.includes("dependencies: sibling"));
	});

	it(
		"refuses a target without a prepublishOnly script",
		{ timeout: 60_000 },
		() => {
			scratch = makeScratch();
			const manifest = JSON.parse(
				readFileSync(join(scratch, "package.json"), "utf-8"),
			);
			delete manifest.scripts.prepublishOnly;
			writeFileSync(
				join(scratch, "package.json"),
				JSON.stringify(manifest, null, 2),
			);
			git(scratch, ["add", "-A"]);
			git(scratch, ["commit", "-qm", "no gate"]);
			const res = runRelease(scratch, ["--dry-run"]);
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("declares no prepublishOnly script"));
		},
	);

	it(
		"skips the pin-mismatch check silently from a checkout run",
		{ timeout: 120_000 },
		() => {
			// The release copy under test is a checkout, not an installed copy, so
			// a mismatched tool pin must not refuse — a check that cannot run
			// should not emit a warning.
			scratch = makeScratch({
				manifest: {
					devDependencies: {
						"node-repo-tooling":
							"github:coreyryanhanson/node-repo-tooling#v9.9.9",
					},
				},
			});
			const res = runRelease(scratch, ["--dry-run"]);
			// The run proceeds past preflight (the pin check skipped silently) and only
			// fails later, at the lock check — the added devDependency has no lock
			// entry. The contract pinned here: a checkout run never refuses on the pin.
			assert.ok(res.stdout.includes("Bumping version"));
			assert.ok(
				!res.stderr.includes("pins node-repo-tooling"),
				"a checkout run must not refuse on the pin",
			);
		},
	);
});

// ---------------------------------------------------------------------------
// Real-run coverage
//
// A stub `npm` placed first on PATH shadows only the network subcommands —
// whoami, the registry probes (npm view), publish and stage — with behavior
// chosen per test through STUB_* variables. Every other subcommand delegates
// to the real npm, so `npm version`, `npm ci --dry-run` and `npm pack` stay
// genuine.
// A stub `npx` alongside it delegates to the real npx, or — with STUB_RESHAPE
// — makes prettier reshape the promoted changelog to exercise the shape
// refusal. Git stays real too: each fixture pushes to a local bare remote,
// so fetch, push and the tag push run for real.
// ---------------------------------------------------------------------------

const REAL_NPM = spawnSync("sh", ["-c", "command -v npm"], {
	encoding: "utf-8",
}).stdout.trim();

const REAL_NPX = spawnSync("sh", ["-c", "command -v npx"], {
	encoding: "utf-8",
}).stdout.trim();
if (REAL_NPM === "" || REAL_NPX === "") {
	throw new Error("no npm/npx on PATH; the stubs have nothing to delegate to");
}

const STUB_DIR = mkdtempSync(join(tmpdir(), "npm-stub-"));
writeFileSync(
	join(STUB_DIR, "npm"),
	String.raw`#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const sub = args[0];
const out = (s) => process.stdout.write(s);
const die = (s) => {
	process.stderr.write(s);
	process.exit(1);
};
if (sub === "whoami") {
	if (process.env.STUB_WHOAMI === "fail") die("npm error token expired\n");
	out("stub-user\n");
} else if (sub === "view") {
	const spec = args[1] ?? "";
	const mode = spec.includes("@") ? process.env.STUB_PROBE : process.env.STUB_LATEST;
	if (mode === "present") out("9.9.9\n");
	else if (mode === "none") die("npm error code E404\nnpm error 404 Not Found\n");
	else if (mode === "error") die("npm error code ECONNREFUSED\nnpm error network down\n");
	else out(mode + "\n");
} else if (sub === "publish") {
	if (process.env.STUB_PUBLISH === "fail") die("npm error publish blocked\n");
	if (process.env.STUB_KEEP) {
		mkdirSync(process.env.STUB_KEEP, { recursive: true });
		copyFileSync(args[1], join(process.env.STUB_KEEP, "published.tgz"));
	}
	if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, args.join(" ") + "\n");
	out("+ stub-pkg@0.1.1\n");
} else if (sub === "stage") {
	// npm stage publish <tgz>; the tarball is the third argument
	if (process.env.STUB_KEEP) {
		mkdirSync(process.env.STUB_KEEP, { recursive: true });
		copyFileSync(args[2], join(process.env.STUB_KEEP, "published.tgz"));
	}
	if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, args.join(" ") + "\n");
	out("+ stub-pkg@0.1.1 staged for approval\n");
} else {
	const res = spawnSync(process.env.NRT_REAL_NPM, args, { stdio: "inherit" });
	process.exit(res.status === null ? 1 : res.status);
}
`,
	{ mode: 0o755 },
);

writeFileSync(
	join(STUB_DIR, "npx"),
	String.raw`#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (process.env.STUB_RESHAPE && args[1] === "prettier") {
	// Break canonical section order: a Changed heading after Fixed (unique in
	// the fixture, so markdownlint's duplicate-heading rule stays quiet).
	// Markdown stays valid so the downstream markdownlint pass succeeds.
	const path = args.find((a) => a.endsWith(".md"));
	writeFileSync(
		path,
		readFileSync(path, "utf-8").replace(
			"### Fixed\n\n- Something worth shipping.\n",
			"### Fixed\n\n- Something worth shipping.\n\n### Changed\n\n- Out of order.\n",
		),
	);
	process.exit(0);
}
const res = spawnSync(process.env.NRT_REAL_NPX, args, { stdio: "inherit" });
process.exit(res.status === null ? 1 : res.status);
`,
	{ mode: 0o755 },
);

afterAll(() => {
	rmSync(STUB_DIR, { recursive: true, force: true });
});

function stubEnv(overrides = {}) {
	return {
		...process.env,
		PATH: `${STUB_DIR}:${process.env.PATH}`,
		NRT_REAL_NPM: REAL_NPM,
		NRT_REAL_NPX: REAL_NPX,
		STUB_WHOAMI: "ok",
		STUB_LATEST: "0.1.0",
		STUB_PROBE: "none",
		STUB_PUBLISH: "ok",
		...overrides,
	};
}

describe("release script, real run (stubbed npm, real git remote)", () => {
	let scratch;
	const dirs = [];

	afterEach(() => {
		if (scratch) rmSync(scratch, { recursive: true, force: true });
		scratch = undefined;
		for (const dir of dirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// Real runs reach assertMainSynced before the registry gates, so every
	// fixture needs a synced origin.
	function makeRealRunScratch(manifest = {}) {
		scratch = makeScratch({ manifest });
		const originRoot = mkdtempSync(join(tmpdir(), "release-origin-"));
		dirs.push(originRoot);
		const bare = join(originRoot, "origin.git");
		const init = spawnSync("git", ["init", "--bare", "-q", bare]);
		if (init.status !== 0) {
			throw new Error(`git init --bare failed: ${init.stderr}`);
		}
		git(scratch, ["remote", "add", "origin", bare]);
		git(scratch, ["push", "-q", "origin", "main"]);
		return bare;
	}

	function lsRemote(bare) {
		return (
			spawnSync("git", ["ls-remote", bare], { encoding: "utf-8" }).stdout ?? ""
		);
	}

	it(
		"publishes the packed tarball and pushes the commit and tag",
		{ timeout: 120_000 },
		() => {
			const bare = makeRealRunScratch();
			const keep = mkdtempSync(join(tmpdir(), "release-keep-"));
			const log = join(keep, "calls.log");
			dirs.push(keep);
			const res = runRelease(
				scratch,
				[],
				stubEnv({ STUB_KEEP: keep, STUB_LOG: log }),
			);
			assert.equal(
				res.status,
				0,
				`expected success:\n${res.stdout}\n${res.stderr}`,
			);
			assert.ok(res.stdout.includes("=== Released stub-pkg@0.1.1 ==="));
			const head = git(scratch, ["rev-parse", "HEAD"]).trim();
			const remote = lsRemote(bare);
			assert.ok(
				remote.includes(`${head}\trefs/heads/main`),
				"origin main is the release commit",
			);
			assert.ok(
				remote.includes("refs/tags/v0.1.1"),
				"origin carries the release tag",
			);
			const published = join(keep, "published.tgz");
			assert.ok(existsSync(published), "the stub received the tarball");
			const changelog = spawnSync(
				"tar",
				["-xzf", published, "-O", "package/CHANGELOG.md"],
				{
					encoding: "utf-8",
				},
			).stdout;
			assert.ok(
				changelog.includes("## [0.1.1] - "),
				"published tarball carries the promoted changelog",
			);
			assert.ok(
				readFileSync(log, "utf-8").trim().endsWith("stub-pkg-0.1.1.tgz"),
			);
		},
	);

	it(
		"--stage hands the tarball to npm stage and reports the staged summary",
		{ timeout: 120_000 },
		() => {
			const bare = makeRealRunScratch();
			const keep = mkdtempSync(join(tmpdir(), "release-keep-"));
			const log = join(keep, "calls.log");
			dirs.push(keep);
			const res = runRelease(
				scratch,
				["--stage"],
				stubEnv({ STUB_KEEP: keep, STUB_LOG: log }),
			);
			assert.equal(
				res.status,
				0,
				`expected success:\n${res.stdout}\n${res.stderr}`,
			);
			assert.ok(
				res.stdout.includes("=== Staged stub-pkg@0.1.1"),
				`expected the staged summary:\n${res.stdout}`,
			);
			assert.ok(
				res.stdout.includes("approve by hand with `npm stage list"),
				`expected the approval hint:\n${res.stdout}`,
			);
			const calls = readFileSync(log, "utf-8")
				.trim()
				.split("\n")
				.filter((call) => call.startsWith("stage "));
			assert.equal(
				calls.length,
				1,
				`one stage call, got:\n${calls.join("\n")}`,
			);
			assert.ok(
				calls[0].startsWith("stage publish ") &&
					calls[0].endsWith("stub-pkg-0.1.1.tgz"),
				`expected npm stage publish <tgz>, got: ${calls[0]}`,
			);
			// the tarball is preserved for the human approval step
			assert.ok(
				existsSync(join(keep, "published.tgz")),
				"the stub received the tarball",
			);
			// staging happens after the release commit, so the tag is pushed
			assert.ok(
				lsRemote(bare).includes("refs/tags/v0.1.1"),
				"origin carries the release tag",
			);
		},
	);

	it(
		"pack failure after the release commit leaves the commit and tag for manual undo",
		{ timeout: 120_000 },
		() => {
			// files: [] keeps CHANGELOG.md out of the tarball, so the pack
			// assertions fail after the commit and tag exist; a real run must
			// stop before publishing and leave both for manual undo.
			makeRealRunScratch({ files: [] });
			const res = runRelease(scratch, [], stubEnv());
			assert.equal(res.status, 1);
			assert.ok(
				res.stderr.includes("Packing or tarball assertions failed"),
				`expected the pack-failure recovery hint:\n${res.stdout}\n${res.stderr}`,
			);
			assert.ok(
				res.stderr.includes("git tag -d v0.1.1"),
				"the hint names the tag to undo",
			);
			assert.ok(
				!res.stdout.includes("Publishing the tarball"),
				"nothing is published after a pack failure",
			);
			assert.equal(
				git(scratch, ["rev-list", "--count", "HEAD"]).trim(),
				"2",
				"the release commit remains for manual undo",
			);
			assert.ok(
				git(scratch, ["tag", "-l", "v0.1.1"]).trim(),
				"the release tag remains for manual undo",
			);
		},
	);

	it(
		"publish failure keeps the release commit and tag and pushes nothing",
		{ timeout: 120_000 },
		() => {
			const bare = makeRealRunScratch();
			const before = git(scratch, ["rev-parse", "HEAD"]).trim();
			const res = runRelease(scratch, [], stubEnv({ STUB_PUBLISH: "fail" }));
			assert.equal(res.status, 1);
			assert.ok(
				res.stderr.includes(
					"Publish failed; the release commit already exists",
				),
			);
			assert.ok(
				git(scratch, ["tag"]).includes("v0.1.1"),
				"the local tag exists for recovery",
			);
			assert.equal(
				git(scratch, ["log", "-1", "--format=%s"]).trim(),
				"release: 0.1.1",
			);
			const remote = lsRemote(bare);
			assert.ok(
				remote.includes(`${before}\trefs/heads/main`),
				"origin main unchanged",
			);
			assert.ok(
				!remote.includes("refs/tags/v0.1.1"),
				"origin carries no release tag",
			);
		},
	);

	it(
		"push failure after publish reports the recovery steps",
		{ timeout: 120_000 },
		() => {
			const bare = makeRealRunScratch();
			const before = git(scratch, ["rev-parse", "HEAD"]).trim();
			writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
			chmodSync(join(bare, "hooks", "pre-receive"), 0o755);
			const res = runRelease(scratch, [], stubEnv());
			assert.equal(res.status, 1);
			assert.ok(
				res.stderr.includes("Publishing succeeded but the push failed"),
			);
			assert.ok(git(scratch, ["tag"]).includes("v0.1.1"));
			const remote = lsRemote(bare);
			assert.ok(
				remote.includes(`${before}\trefs/heads/main`),
				"origin main unchanged",
			);
			assert.ok(
				!remote.includes("refs/tags/v0.1.1"),
				"origin carries no release tag",
			);
		},
	);

	it("refuses when npm whoami fails", { timeout: 60_000 }, () => {
		makeRealRunScratch();
		const res = runRelease(scratch, [], stubEnv({ STUB_WHOAMI: "fail" }));
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("npm whoami failed"));
	});

	it(
		"refuses a target version already on the registry",
		{ timeout: 60_000 },
		() => {
			makeRealRunScratch();
			const res = runRelease(scratch, [], stubEnv({ STUB_PROBE: "present" }));
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("EPUBLISHCONFLICT"));
		},
	);

	it(
		"refuses when the registry probe fails for another reason",
		{ timeout: 60_000 },
		() => {
			makeRealRunScratch();
			const res = runRelease(scratch, [], stubEnv({ STUB_PROBE: "error" }));
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("refusing to guess"));
		},
	);

	it(
		"refuses a local version ahead of the registry's latest",
		{ timeout: 60_000 },
		() => {
			makeRealRunScratch();
			const res = runRelease(scratch, [], stubEnv({ STUB_LATEST: "0.0.9" }));
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("never published"));
		},
	);

	it(
		"refuses a target that would not advance latest",
		{ timeout: 60_000 },
		() => {
			makeRealRunScratch();
			const res = runRelease(scratch, [], stubEnv({ STUB_LATEST: "0.5.0" }));
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("would not advance"));
		},
	);

	it(
		"refuses when the formatter's rewrite breaks normalized shape",
		{ timeout: 60_000 },
		() => {
			const bare = makeRealRunScratch();
			const before = git(scratch, ["rev-parse", "HEAD"]).trim();
			const res = runRelease(scratch, [], stubEnv({ STUB_RESHAPE: "1" }));
			assert.equal(res.status, 1);
			assert.ok(
				res.stderr.includes("out of normalized shape"),
				`expected the shape refusal:\n${res.stdout}\n${res.stderr}`,
			);
			// The refusal is pre-commit: nothing was committed, tagged or pushed.
			assert.equal(git(scratch, ["rev-parse", "HEAD"]).trim(), before);
			assert.equal(git(scratch, ["tag"]).trim(), "");
			assert.ok(
				lsRemote(bare).includes(`${before}\trefs/heads/main`),
				"origin main unchanged",
			);
			assert.ok(!lsRemote(bare).includes("refs/tags/"));
		},
	);

	it("refuses when local main is not origin/main", { timeout: 60_000 }, () => {
		makeRealRunScratch();
		writeFileSync(join(scratch, "extra.txt"), "x\n");
		git(scratch, ["add", "-A"]);
		git(scratch, ["commit", "-qm", "extra"]);
		const res = runRelease(scratch, [], stubEnv());
		assert.equal(res.status, 1);
		assert.ok(res.stderr.includes("local main is not origin/main"));
	});

	it(
		"refuses a mismatched tool pin from an installed copy",
		{ timeout: 60_000 },
		() => {
			// Copy the tool into a fixture node_modules layout so the installed-copy
			// gate activates; a checkout run (the describe above) skips it.
			const installed = mkdtempSync(join(tmpdir(), "installed-tool-"));
			dirs.push(installed);
			const pkgDir = join(installed, "node_modules", "node-repo-tooling");
			mkdirSync(pkgDir, { recursive: true });
			for (const name of ["release.mjs", "normalize-changelog.mjs"]) {
				copyFileSync(join(dirname(RELEASE), name), join(pkgDir, name));
			}
			writeFileSync(
				join(pkgDir, "package.json"),
				JSON.stringify({ name: "node-repo-tooling", version: "0.1.0" }),
			);
			scratch = makeScratch({
				manifest: {
					devDependencies: {
						"node-repo-tooling":
							"github:coreyryanhanson/node-repo-tooling#v9.9.9",
					},
				},
			});
			const res = spawnSync(
				process.execPath,
				[join(pkgDir, "release.mjs"), ".", "patch", "--dry-run"],
				{ cwd: scratch, encoding: "utf-8" },
			);
			assert.equal(res.status, 1);
			assert.ok(res.stderr.includes("pins node-repo-tooling at v9.9.9"));
			assert.ok(res.stderr.includes("but this is v0.1.0"));
		},
	);
});
