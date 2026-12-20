/**
 * Unit tests for release.mjs's exported pure helpers. These pin the logic the
 * e2e suite can only reach through 120 s child-process runs, so naming and
 * classification edge cases fail here in milliseconds.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
	bumpVersion,
	compareVersions,
	findForbiddenMembers,
	missingFilesEntries,
} from "../release.mjs";

describe("bumpVersion", () => {
	it("bumps each segment", () => {
		assert.equal(bumpVersion("1.2.3", "patch"), "1.2.4");
		assert.equal(bumpVersion("1.2.3", "minor"), "1.3.0");
		assert.equal(bumpVersion("1.2.3", "major"), "2.0.0");
	});

	it("carries across segment boundaries", () => {
		assert.equal(bumpVersion("0.0.9", "patch"), "0.0.10");
		assert.equal(bumpVersion("0.9.5", "minor"), "0.10.0");
		assert.equal(bumpVersion("0.1.0", "major"), "1.0.0");
		assert.equal(bumpVersion("9.9.9", "major"), "10.0.0");
	});
});

describe("compareVersions", () => {
	it("orders numerically, not lexically", () => {
		assert.ok(compareVersions("0.10.0", "0.9.0") > 0);
		assert.ok(compareVersions("1.0.0", "1.0.10") < 0);
	});

	it("handles equality", () => {
		assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
	});
});

describe("missingFilesEntries", () => {
	const files = ["bin.mjs", "lib/", "!secret.txt"];

	it("strips the package/ prefix and reports uncovered entries", () => {
		const members = ["package/bin.mjs", "package/lib/util.mjs"];
		assert.deepEqual(missingFilesEntries(members, files), []);
		assert.deepEqual(missingFilesEntries(["package/bin.mjs"], files), ["lib/"]);
		// `!`-negations are skipped by design; their exclusions are asserted
		// positively via findForbiddenMembers instead.
		assert.deepEqual(missingFilesEntries([], files), ["bin.mjs", "lib/"]);
	});

	it("requires verbatim match for file entries and prefix match for dirs", () => {
		// A directory entry is not satisfied by the directory itself as a member.
		assert.ok(missingFilesEntries(["package/lib"], files).includes("lib/"));
		// A file entry is not satisfied by a same-prefix sibling.
		assert.ok(
			missingFilesEntries(["package/bin.mjs.bak"], files).includes("bin.mjs"),
		);
	});

	it("treats a bare files[] entry with members under it as a directory", () => {
		assert.deepEqual(
			missingFilesEntries(
				["package/src/index.ts", "package/package.json"],
				["src", "package.json"],
			),
			[],
		);
		assert.deepEqual(missingFilesEntries(["package/src.bak/x"], ["src"]), [
			"src",
		]);
	});
});

describe("findForbiddenMembers", () => {
	it("flags forbidden segments and filenames, without the package/ prefix", () => {
		assert.deepEqual(
			findForbiddenMembers([
				"package/bin.mjs",
				"package/__tests__/x.test.mjs",
				"package/sub/tsconfig.json",
				"package/node_modules/pkg/index.js",
			]),
			[
				"__tests__/x.test.mjs",
				"sub/tsconfig.json",
				"node_modules/pkg/index.js",
			],
		);
	});

	it("does not flag benign lookalikes", () => {
		assert.deepEqual(
			findForbiddenMembers(["package/testsuite", "package/tsconfig.bak"]),
			[],
		);
	});
});
