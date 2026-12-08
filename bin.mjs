#!/usr/bin/env node
/**
 * One bin for every subcommand, dispatched to its script as a child process,
 * never an import — the rationale lives in README.md
 * ("Installation and the bin").
 */

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const SUBCOMMANDS = {
	sync: "sync.mjs",
	release: "release.mjs",
	"normalize-changelog": "normalize-changelog.mjs",
};

const usage = `usage: node-repo-tooling <subcommand> [args]

  sync [--check] [target]
  release <repo> <patch|minor|major|x.y.z> [--dry-run] [--stage]
  normalize-changelog [--sections] [--tighten] <files…>`;

const subcommand = process.argv[2];
if (subcommand === undefined || !Object.hasOwn(SUBCOMMANDS, subcommand)) {
	console.error(usage);
	process.exit(2);
}

const script = join(HERE, SUBCOMMANDS[subcommand]);
const result = spawnSync(process.execPath, [script, ...process.argv.slice(3)], {
	stdio: "inherit",
});
// status is null when the child dies on a signal or could not be spawned;
// process.exit(null) is exit 0 — Ctrl-C mid-release must not report success
process.exit(result.status ?? 1);
