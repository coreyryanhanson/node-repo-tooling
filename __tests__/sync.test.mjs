import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { sync } from "../sync.mjs";

const noop = () => {};

const tempDirs = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture(
	manifest = {
		name: "fixture",
		version: "0.0.1",
		type: "module",
		scripts: { test: "npm test" },
	},
) {
	const dir = mkdtempSync(join(tmpdir(), "repo-tooling-"));
	tempDirs.push(dir);
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
	mkdirSync(join(dir, ".git"));
	return dir;
}

/** Snapshot every file (path → contents) under dir, skipping nothing. */
function snapshot(dir, base = dir, acc = {}) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) snapshot(path, base, acc);
		else acc[path.slice(base.length + 1)] = readFileSync(path, "utf-8");
	}
	return acc;
}

test("adds tooling to a bare repo without touching existing entries", () => {
	const dir = fixture();
	sync(dir, noop);

	const template = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
	);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));

	for (const file of [
		".prettierrc.json",
		".oxlintrc.json",
		".oxfmtrc.json",
		".markdownlint-cli2.jsonc",
	]) {
		assert.equal(
			readFileSync(join(dir, file), "utf-8"),
			readFileSync(new URL(`../${file}`, import.meta.url), "utf-8"),
			`${file} copied byte-identical`,
		);
	}

	assert.equal(manifest.scripts.test, "npm test", "existing script untouched");
	assert.equal(manifest.scripts.lint, template.scripts.lint);
	assert.equal(
		manifest.scripts.prepare,
		"husky",
		"prepare is enforced directly, not via the template",
	);
	assert.equal(
		manifest.scripts.selftest,
		undefined,
		"tooling-only script not given to targets",
	);
	assert.equal(
		manifest.devDependencies.prettier,
		template.devDependencies.prettier,
	);
	assert.equal(manifest.lintStaged, undefined);
	assert.deepEqual(manifest["lint-staged"], template["lint-staged"]);

	const hook = join(dir, ".husky", "pre-commit");
	assert.ok(existsSync(hook));
	assert.ok((statSync(hook).mode & 0o111) !== 0, "hook is executable");

	const gitignore = readFileSync(join(dir, ".gitignore"), "utf-8");
	assert.ok(gitignore.includes("node_modules/"));
	assert.ok(gitignore.includes(".husky/_"));
});

test("registry-owned entries are overwritten with the pin", () => {
	const dir = fixture({
		name: "fixture",
		type: "module",
		devDependencies: { prettier: "1.0.0" },
		"lint-staged": { "**/*.md": ["some-other-formatter"] },
	});

	const { warnings } = sync(dir, noop);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	const template = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
	);

	assert.deepEqual(warnings, [], "registry-owned drift is not a warning");
	assert.equal(
		manifest.devDependencies.prettier,
		template.devDependencies.prettier,
		"divergent devDep overwritten with the pin",
	);
	assert.deepEqual(
		manifest["lint-staged"],
		template["lint-staged"],
		"divergent lint-staged overwritten with the pin",
	);
});

test("a changed devDependencies pin warns that the lockfile is stale", () => {
	const dir = fixture({
		name: "fixture",
		type: "module",
		devDependencies: { prettier: "1.0.0" },
	});
	writeFileSync(join(dir, "package-lock.json"), "{}\n");

	const { warnings } = sync(dir, noop);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /package-lock\.json/);
	assert.match(warnings[0], /npm install/);
});

test("repo-owned scripts are kept with a warning", () => {
	const dir = fixture({
		name: "fixture",
		type: "module",
		scripts: { test: "npm test", lint: "custom-lint" },
	});

	const { warnings } = sync(dir, noop);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));

	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /scripts\.lint/);
	assert.equal(manifest.scripts.lint, "custom-lint", "repo script kept");
	assert.equal(
		manifest.scripts.fmt,
		"oxfmt",
		"non-divergent additions still applied",
	);
});

test("a prepare script without husky gains && husky, and the fix is idempotent", () => {
	const dir = fixture({
		name: "fixture",
		type: "module",
		scripts: { prepare: "npm run build" },
	});

	const { warnings } = sync(dir, noop);
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	assert.equal(
		manifest.scripts.prepare,
		"npm run build && husky",
		"prepare gains husky",
	);
	assert.deepEqual(warnings, []);

	const second = sync(dir, noop);
	assert.equal(second.warnings.length, 0, "appended prepare is in sync");
	assert.equal(second.changed, false, "second run changes nothing");
});

test("second run on an in-sync target changes nothing", () => {
	const dir = fixture();
	sync(dir, noop);
	const before = snapshot(dir);
	const { changed, warnings } = sync(dir, noop);
	assert.deepEqual(snapshot(dir), before);
	assert.equal(changed, false);
	assert.deepEqual(warnings, []);
});

test("a version bump propagates on re-sync", () => {
	const dir = fixture();
	sync(dir, noop);
	// simulate the target sitting on an older pin from a previous registry
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	manifest.devDependencies.prettier = "3.9.0";
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);

	const { warnings } = sync(dir, noop);
	const after = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
	const template = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
	);

	assert.deepEqual(warnings, []);
	assert.equal(
		after.devDependencies.prettier,
		template.devDependencies.prettier,
		"target converged onto the current pin",
	);
});

test("existing .prettierignore lines survive; required lines are appended", () => {
	const dir = fixture();
	writeFileSync(join(dir, ".prettierignore"), "dist/\ncoverage/\n");
	sync(dir, noop);
	assert.equal(
		readFileSync(join(dir, ".prettierignore"), "utf-8"),
		"dist/\ncoverage/\npackage-lock.json\n",
		"repo-owned ignore entries kept, required line appended",
	);

	const bare = fixture();
	sync(bare, noop);
	assert.equal(
		readFileSync(join(bare, ".prettierignore"), "utf-8"),
		"package-lock.json\n",
	);
});

test("missing .gitignore is created; existing one only gains missing lines", () => {
	const dir = fixture();
	writeFileSync(join(dir, ".gitignore"), "dist/\n");
	sync(dir, noop);
	assert.equal(
		readFileSync(join(dir, ".gitignore"), "utf-8"),
		"dist/\nnode_modules/\n.husky/_\n",
	);

	const bare = fixture();
	sync(bare, noop);
	assert.ok(
		readFileSync(join(bare, ".gitignore"), "utf-8").includes("node_modules/"),
	);
});

test("a non-repo target is refused before anything is copied", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-tooling-"));
	tempDirs.push(dir);
	assert.throws(() => sync(dir, noop), /no package\.json/);
	assert.equal(readdirSync(dir).length, 0, "target untouched");
});

test("a non-git target is refused before anything is copied", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-tooling-"));
	tempDirs.push(dir);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "fixture" }, null, "\t"),
	);
	assert.throws(() => sync(dir, noop), /no \.git/);
	assert.equal(readdirSync(dir).length, 1, "only package.json present");
});

test("invalid package.json is refused before anything is written", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-tooling-"));
	tempDirs.push(dir);
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, "package.json"), '{"name": "fixture",}');
	assert.throws(() => sync(dir, noop), /not valid JSON/);
	assert.equal(readdirSync(dir).length, 2, "target untouched");
});

test("a malformed package.json section is refused before anything is written", () => {
	const dir = fixture({
		name: "fixture",
		type: "module",
		"lint-staged": "oops",
	});
	const before = snapshot(dir);
	assert.throws(() => sync(dir, noop), /lint-staged must be an object/);
	assert.deepEqual(snapshot(dir), before, "target untouched");
});

test("a target without .pi-lens.json receives the pin", () => {
	const dir = fixture();
	sync(dir, noop);
	const pilens = JSON.parse(readFileSync(join(dir, ".pi-lens.json"), "utf-8"));
	const template = JSON.parse(
		readFileSync(new URL("../.pi-lens.json", import.meta.url), "utf-8"),
	);
	assert.deepEqual(pilens, template);
});

test("repo-owned .pi-lens.json keys are preserved while format is pinned", () => {
	const dir = fixture();
	writeFileSync(
		join(dir, ".pi-lens.json"),
		`${JSON.stringify(
			{
				format: { enabled: true, printWidth: 80 },
				rules: { "nested-ternary": {} },
			},
			null,
			"\t",
		)}\n`,
	);

	sync(dir, noop);
	const pilens = JSON.parse(readFileSync(join(dir, ".pi-lens.json"), "utf-8"));
	assert.equal(pilens.format.enabled, false, "format pinned off");
	assert.equal(
		pilens.format.printWidth,
		80,
		"target's other format settings kept",
	);
	assert.deepEqual(
		pilens.rules,
		{ "nested-ternary": {} },
		"repo-owned keys kept",
	);
});

test("an already-in-sync .pi-lens.json is left byte-identical", () => {
	const dir = fixture();
	writeFileSync(
		join(dir, ".pi-lens.json"),
		`{\n\t"format": {\n\t\t"enabled": false\n\t}\n}\n`,
	);
	const before = readFileSync(join(dir, ".pi-lens.json"), "utf-8");

	sync(dir, noop);
	assert.equal(readFileSync(join(dir, ".pi-lens.json"), "utf-8"), before);
});

test("an invalid .pi-lens.json is refused before anything is written", () => {
	const dir = fixture();
	writeFileSync(join(dir, ".pi-lens.json"), '{"format":');
	const before = snapshot(dir);

	assert.throws(() => sync(dir, noop), /\.pi-lens\.json is not valid JSON/);
	assert.deepEqual(snapshot(dir), before, "target untouched");
});

test("--check reports drift and writes nothing", () => {
	const dir = fixture();
	const before = snapshot(dir);
	const drifted = sync(dir, noop, { check: true });
	assert.equal(drifted.changed, true, "bare repo would change");
	assert.deepEqual(snapshot(dir), before, "check wrote nothing");

	sync(dir, noop);
	const after = snapshot(dir);
	const inSync = sync(dir, noop, { check: true });
	assert.equal(inSync.changed, false, "synced repo is in sync");
	assert.deepEqual(snapshot(dir), after, "check still wrote nothing");
	// The warned-does-not-fail-check contract is pinned at CLI level (exit
	// codes) in "the CLI exits 3 from --check on drift and 0 when in sync".
});

test("explicit executable bit survives re-sync of the hook", () => {
	const dir = fixture();
	sync(dir, noop);
	chmodSync(join(dir, ".husky", "pre-commit"), 0o644);
	sync(dir, noop);
	assert.ok((statSync(join(dir, ".husky", "pre-commit")).mode & 0o111) !== 0);
});

test("sync.mjs invoked through a symlink still runs", () => {
	const dir = fixture();
	const linkDir = mkdtempSync(join(tmpdir(), "repo-tooling-"));
	tempDirs.push(linkDir);
	const link = join(linkDir, "sync.mjs");
	symlinkSync(new URL("../sync.mjs", import.meta.url).pathname, link);

	const run = spawnSync(process.execPath, [link, "--check", dir]);
	assert.equal(run.status, 3, "drift is detected through the symlink");
	assert.match(String(run.stdout), /would copy/, "sync actually ran");
});

test("sync refuses to run on the tooling repo itself", () => {
	const here = new URL("..", import.meta.url).pathname;
	assert.throws(() => sync(here, noop), /tooling repo itself/);
});

test("minified JSON is accepted and its style preserved", () => {
	const dir = fixture();
	writeFileSync(join(dir, ".pi-lens.json"), `{"format":{"enabled":false}}`);
	sync(dir, noop);
	assert.equal(
		readFileSync(join(dir, ".pi-lens.json"), "utf-8"),
		`{"format":{"enabled":false}}`,
		"minified in-sync file stays byte-identical",
	);

	const minified = fixture();
	writeFileSync(
		join(minified, "package.json"),
		`{"name":"fixture","version":"0.0.1","type":"module","scripts":{"test":"npm test"}}`,
	);
	const result = sync(minified, noop);
	const after = readFileSync(join(minified, "package.json"), "utf-8");
	assert.equal(result.warnings.length, 0);
	assert.ok(
		"oxlint" in JSON.parse(after).devDependencies,
		"drift still applied to a minified package.json",
	);
	assert.ok(!after.includes("\n\t"), "minified style preserved");
});

test("a 2-space package.json keeps its indentation", () => {
	const dir = fixture();
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify(
			{
				name: "fixture",
				version: "0.0.1",
				type: "module",
				scripts: { test: "npm test" },
			},
			null,
			"  ",
		)}\n`,
	);

	sync(dir, noop);
	const after = readFileSync(join(dir, "package.json"), "utf-8");
	assert.match(
		after.split("\n")[1],
		/^ {2}"name":/,
		"sync rewrites the manifest in the repo's own indent, not the registry's",
	);
	assert.ok(!after.includes("\t"), "registry tabs do not leak in");
});

test("unknown options are rejected instead of ignored", () => {
	const entry = new URL("../sync.mjs", import.meta.url).pathname;
	const dir = fixture();
	const before = snapshot(dir);

	const run = spawnSync(process.execPath, [entry, "--chek", dir]);
	assert.equal(run.status, 2, "a typo'd --check must not become a write");
	assert.match(String(run.stderr), /unknown option/);
	assert.deepEqual(snapshot(dir), before, "nothing was written");
});

test("the CLI exits 3 from --check on drift and 0 when in sync", () => {
	const entry = new URL("../sync.mjs", import.meta.url).pathname;

	const drifted = spawnSync(process.execPath, [entry, "--check", fixture()]);
	assert.equal(drifted.status, 3, "unsynced target: exit 3 (drift, not error)");

	const dir = fixture();
	sync(dir, noop);
	const inSync = spawnSync(process.execPath, [entry, "--check", dir]);
	assert.equal(inSync.status, 0, "synced target: exit 0");
	assert.match(String(inSync.stdout), /in sync/, "in-sync run says so");

	const applied = spawnSync(process.execPath, [entry, fixture()]);
	assert.match(String(applied.stdout), /: synced/, "write run reports synced");

	const warned = fixture({
		name: "fixture",
		type: "module",
		scripts: { lint: "custom-lint" },
	});
	sync(warned, noop);
	const warnedResult = spawnSync(process.execPath, [entry, "--check", warned]);
	assert.equal(
		warnedResult.status,
		0,
		"kept script warns but does not fail the check",
	);
	assert.match(String(warnedResult.stdout), /warning: scripts\.lint/);
});

test("a bare target receives the shared CI caller", () => {
	const dir = fixture();
	const checked = sync(dir, noop, { check: true });
	assert.equal(checked.changed, true, "the caller counts as drift");
	const { warnings } = sync(dir, noop);
	assert.deepEqual(warnings, [], "bare repo gets the caller without warnings");
	assert.match(
		readFileSync(join(dir, ".github", "workflows", "ci.yml"), "utf-8"),
		/uses: coreyryanhanson\/node-repo-tooling\/\.github\/workflows\/ci\.yml@main/,
	);
});

test("a target's own CI workflow is kept with a warning, not overwritten", () => {
	const dir = fixture();
	mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
	writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: Custom\n");

	const { warnings } = sync(dir, noop);
	assert.equal(
		readFileSync(join(dir, ".github", "workflows", "ci.yml"), "utf-8"),
		"name: Custom\n",
		"hand-written CI is never overwritten",
	);
	assert.match(warnings.join("\n"), /own workflow/);
});

test("coexisting workflow files are reported alongside the caller", () => {
	const dir = fixture();
	mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
	writeFileSync(
		join(dir, ".github", "workflows", "tests.yml"),
		"name: Tests\n",
	);

	const lines = [];
	const { warnings } = sync(dir, (line) => lines.push(line));
	assert.match(lines.join("\n"), /note: .*tests\.yml/);
	assert.deepEqual(warnings, [], "coexistence is informational, not drift");
	assert.equal(
		readFileSync(join(dir, ".github", "workflows", "tests.yml"), "utf-8"),
		"name: Tests\n",
	);
});
