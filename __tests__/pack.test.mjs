/**
 * The files pack list is a hard contract, not packaging polish: installed as
 * a git dependency, sync and the bin read every artifact from their own
 * install directory, and npm ships only what `files` lists. One omitted
 * entry means the checkout works while the installed copy fails on a
 * consumer repo — a failure the checkout-based suite cannot see. These tests
 * run `npm pack --dry-run` and assert the tarball's exact contents.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { CALLER_TEMPLATE, COPIED_FILES, HOOK, PILENS_FILE } from "../sync.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The tarball's contents, from npm itself — the authority on what ships. */
function packPaths() {
	const [pack] = JSON.parse(
		execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
			cwd: REPO_ROOT,
			encoding: "utf-8",
		}),
	);
	return new Set(pack.files.map((file) => file.path));
}

test("the tarball contains exactly the pack list plus the always-included trio", () => {
	const manifest = JSON.parse(
		readFileSync(`${REPO_ROOT}/package.json`, "utf-8"),
	);
	const expected = new Set([
		...manifest.files,
		// npm always includes these, whatever `files` says
		"package.json",
		"README.md",
		"LICENSE",
	]);
	const actual = packPaths();
	assert.deepEqual([...actual].sort(), [...expected].sort());
});

test("every path the tools read from their own install directory ships", () => {
	const selfReads = [
		// sync.mjs's template reads
		...COPIED_FILES,
		HOOK,
		PILENS_FILE,
		CALLER_TEMPLATE,
		"package.json", // sync reads this manifest as the version registry
		// the bin spawns these scripts from their own install directory
		"bin.mjs",
		"sync.mjs",
		"release.mjs",
		"normalize-changelog.mjs",
	];
	const shipped = packPaths();
	for (const path of selfReads) {
		assert.ok(shipped.has(path), `${path} is read by the tools but not packed`);
	}
});
