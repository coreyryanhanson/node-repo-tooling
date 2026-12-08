/**
 * The bin is a thin dispatcher: it must spawn the subcommand's script, never
 * import it — each script gates its CLI on being invoked directly, so an
 * imported script runs nothing and exits 0, which for `sync --check` would
 * be a false green where the contract is exit 1 on drift.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin.mjs", import.meta.url));

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "repo-tooling-bin-"));
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify({ name: "fixture", version: "0.0.1" }, null, "\t")}\n`,
	);
	mkdirSync(join(dir, ".git"));
	return dir;
}

test("an unknown or missing subcommand exits 2 with usage on stderr", () => {
	// "toString" must be refused as a prototype key, not dispatched
	for (const args of [[], ["bogus"], ["toString"]]) {
		const result = spawnSync(process.execPath, [BIN, ...args], {
			encoding: "utf-8",
		});
		assert.equal(result.status, 2);
		assert.match(result.stderr, /usage: node-repo-tooling/);
	}
});

test("dispatching sync --check propagates the child's exit 3, not a false green", () => {
	const result = spawnSync(
		process.execPath,
		[BIN, "sync", "--check", fixture()],
		{ encoding: "utf-8" },
	);
	assert.equal(result.status, 3, "an imported sync would exit 0 here");
	assert.match(result.stdout, /would /);
});
