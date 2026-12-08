/**
 * Tests for normalize-changelog.mjs: the --sections normalizer (canonical
 * ordering, duplicate merging, and the fail-closed guards), --tighten
 * spacing, and the promotion helpers the release script builds on
 * (findUnreleased, hasUnreleasedEntries, promoteUnreleased, sectionProblems).
 * Prose wrapping
 * is pinned by prettier --check in `lint:md`; the prettier-stability test
 * pins the other direction — prettier never undoes a structural pass.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
	findUnreleased,
	hasUnreleasedEntries,
	normalizeSections,
	promoteUnreleased,
	sectionProblems,
	tightenSpacing,
} from "../normalize-changelog.mjs";

const SCRIPT = fileURLToPath(
	new URL("../normalize-changelog.mjs", import.meta.url),
);
const HERE = dirname(fileURLToPath(import.meta.url));
const prettierBin = createRequire(import.meta.url).resolve(
	"prettier/bin/prettier.cjs",
);

const SAMPLE = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Fixed",
	"",
	"- fix bullet",
	"",
	"## [0.7.2] - 2026-10-07",
	"",
	"### Changed",
	"",
	"- raised the floor",
	"",
];

describe("findUnreleased / hasUnreleasedEntries", () => {
	it("finds the Unreleased body and its entries", () => {
		const body = findUnreleased(SAMPLE);
		assert.notEqual(body, null);
		assert.ok(body.join("\n").includes("- fix bullet"));
		assert.equal(hasUnreleasedEntries(SAMPLE), true);
	});

	it("treats a blank-only Unreleased body as empty", () => {
		const src = ["## [Unreleased]", "", "## [0.1.0] - 2026-01-01"];
		assert.equal(hasUnreleasedEntries(src), false);
	});

	it("returns null when there is no Unreleased heading", () => {
		assert.equal(findUnreleased(["## [0.1.0] - 2026-01-01"]), null);
		assert.equal(findUnreleased(["just a doc"]), null);
	});
});

describe("sectionProblems", () => {
	it("accepts a version block whose content sits in approved sections", () => {
		assert.deepEqual(sectionProblems(SAMPLE), []);
	});

	it("flags content placed directly under the version heading", () => {
		const src = [
			"## [Unreleased]",
			"",
			"First release.",
			"",
			"### Added",
			"",
			"- a",
		];
		const problems = sectionProblems(src);
		assert.equal(problems.length, 1);
		assert.ok(problems[0].includes("First release."));
		assert.ok(problems[0].includes("not under a ### section"));
	});

	it("flags a section heading outside the approved vocabulary", () => {
		const src = ["## [Unreleased]", "", "### Refuses", "", "- a"];
		const problems = sectionProblems(src);
		assert.equal(problems.length, 1);
		assert.ok(problems[0].includes("### Refuses"));
		assert.ok(problems[0].includes("use one of New Features"));
	});

	it("ignores non-version blocks and fenced content", () => {
		const src = [
			"# Changelog",
			"",
			"Some prose.",
			"",
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"```",
			"### NotASection",
			"```",
		];
		assert.deepEqual(sectionProblems(src), []);
	});

	it("flags fenced content sitting above the first section", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"```",
			"install notes",
			"```",
			"",
			"### Added",
			"",
			"- a",
		];
		const problems = sectionProblems(src);
		assert.equal(problems.length, 1);
		assert.ok(problems[0].includes("fenced content 'install notes'"));
		assert.ok(problems[0].includes("not under a ### section"));
	});

	it("flags a code fence that is never closed", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- a",
			"",
			"```",
			"## [0.2.0] - 2026-02-02 would be swallowed",
		];
		const problems = sectionProblems(src);
		assert.equal(problems.length, 1);
		assert.ok(problems[0].includes("never closed"));
	});

	it("reports an unclosed fence once, not per fenced line", () => {
		const src = ["## [0.1.0]", "", "```", "all fenced", "no sections"];
		const problems = sectionProblems(src);
		assert.equal(problems.length, 1);
		assert.ok(problems[0].includes("never closed"));
	});
});

describe("promoteUnreleased", () => {
	it("replaces the heading and inserts a fresh empty Unreleased above", () => {
		const out = promoteUnreleased(SAMPLE, "0.8.0", "2026-11-01");
		assert.notEqual(out, null);
		const text = out.join("\n");
		assert.ok(text.includes("## [Unreleased]\n\n## [0.8.0] - 2026-11-01"));
		assert.equal(text.match(/## \[Unreleased\]/g).length, 1);
		assert.ok(text.includes("- fix bullet"));
		assert.ok(text.includes("## [0.7.2] - 2026-10-07"));
	});

	it("returns null when the heading is missing", () => {
		assert.equal(
			promoteUnreleased(["## [0.1.0] - 2026-01-01"], "0.2.0", "2026-01-02"),
			null,
		);
	});

	it("ignores an Unreleased heading inside a code fence", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"```md",
			"## [Unreleased]",
			"```",
		];
		assert.equal(promoteUnreleased(src, "0.2.0", "2026-01-02"), null);
	});
});

describe("normalizeSections", () => {
	it("reorders known sections into canonical order", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- fix bullet",
			"",
			"### Added",
			"",
			"- added bullet",
			"",
		];
		const result = normalizeSections(src);
		assert.notEqual(result, null);
		assert.ok(result.notes.join("\n").includes("Added, Fixed"));
		const text = result.lines.join("\n");
		assert.ok(text.indexOf("### Added") < text.indexOf("### Fixed"));
	});

	it("merges duplicate sections, preserving bullet order", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- first add",
			"",
			"### Added",
			"",
			"- second add",
			"",
		];
		const result = normalizeSections(src);
		const text = result.lines.join("\n");
		assert.equal(text.match(/### Added/g).length, 1);
		assert.ok(text.indexOf("- first add") < text.indexOf("- second add"));
	});

	it("leaves a version with an unknown section heading unsorted but still merges duplicates", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- fix bullet",
			"",
			"### Added",
			"",
			"- first add",
			"",
			"### Added",
			"",
			"- second add",
			"",
			"### Initial release — something custom",
			"",
			"- stays put",
			"",
		];
		const result = normalizeSections(src);
		const text = result.lines.join("\n");
		// Fixed stays ahead of Added because the unknown section blocks reorder
		assert.ok(text.indexOf("### Fixed") < text.indexOf("### Added"));
		assert.equal(text.match(/### Added/g).length, 1);
	});

	it("returns null for content that is already normalized", () => {
		const src = [
			"# Changelog",
			"",
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- bullet",
			"",
		];
		assert.equal(normalizeSections(src), null);
		assert.equal(normalizeSections(["just", "a", "doc"]), null);
	});
});

describe("tightenSpacing", () => {
	it("drops blank lines between consecutive bullets", () => {
		const src = ["### Added", "", "- first", "", "- second", "", "- third", ""];
		assert.deepEqual(tightenSpacing(src), [
			"### Added",
			"",
			"- first",
			"- second",
			"- third",
			"",
		]);
	});

	it("keeps blank lines around headings, prose, and fences", () => {
		const src = [
			"- last bullet of the list",
			"",
			"### Fixed",
			"",
			"prose paragraph",
			"",
			"```md",
			"- not a bullet",
			"```",
			"",
			"- next bullet",
		];
		assert.equal(tightenSpacing(src), null);
	});

	it("drops a blank between a bullet's continuation and the next bullet", () => {
		const src = [
			"- **first bullet** — wraps over",
			"  several continuation lines here.",
			"",
			"- **second bullet** — starts fresh.",
		];
		assert.deepEqual(tightenSpacing(src), [
			"- **first bullet** — wraps over",
			"  several continuation lines here.",
			"- **second bullet** — starts fresh.",
		]);
	});

	it("drops blank lines before a nested list under a bullet", () => {
		const src = [
			"- parent bullet",
			"",
			"  - nested item",
			"",
			"  - nested sibling",
		];
		assert.deepEqual(tightenSpacing(src), [
			"- parent bullet",
			"  - nested item",
			"  - nested sibling",
		]);
	});

	it("is idempotent", () => {
		const src = [
			"- first",
			"",
			"- second",
			"",
			"### Fixed",
			"",
			"- fix",
			"",
			"- more",
			"",
		];
		const once = tightenSpacing(src);
		assert.notEqual(once, null);
		assert.equal(tightenSpacing(once), null);
	});
});

describe("prettier stability", () => {
	it("output survives prettier --check unchanged, and prettier never undoes a pass", () => {
		const dir = mkdtempSync(join(tmpdir(), "normalize-test-"));
		try {
			const file = join(dir, "cl.md");
			const src = [
				"# Changelog",
				"",
				"## [0.1.0] - 2026-01-01",
				"",
				"### Fixed",
				"",
				"- fix bullet",
				"",
				"- second fix",
				"",
				"prose under the width limit stays on one line.",
				"",
				"### Added",
				"",
				"- first add",
				"",
				"- second add",
				"",
				"```md",
				"- not a bullet inside a fence",
				"```",
				"",
			];
			const normalized = normalizeSections(src);
			assert.notEqual(normalized, null);
			const tightened = tightenSpacing(normalized.lines);
			assert.notEqual(tightened, null);
			writeFileSync(file, `${tightened.join("\n")}\n`);
			// --check exits 0 only when prettier would write identical bytes;
			// --config pins the run to the shared config (the fixture's tmpdir
			// is outside the repo, so config lookup would not find it)
			execFileSync(
				process.execPath,
				[
					prettierBin,
					"--config",
					join(HERE, "..", ".prettierrc.json"),
					"--check",
					file,
				],
				{ stdio: "pipe" },
			);
			// the formatted bytes are still normalized and tight: prettier
			// preserves list looseness, so it cannot undo the structural passes
			const lines = readFileSync(file, "utf-8").split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			assert.equal(normalizeSections(lines), null);
			assert.equal(tightenSpacing(lines), null);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("CLI", () => {
	it("exits non-zero with the path in the message for an unreadable file", () => {
		const dir = mkdtempSync(join(tmpdir(), "normalize-test-"));
		try {
			const missing = join(dir, "does-not-exist.md");
			assert.throws(
				() => execFileSync("node", [SCRIPT, missing], { stdio: "pipe" }),
				(err) => String(err.stderr).includes(missing),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("applies --sections in place, exactly as the grammar defines", () => {
		const dir = mkdtempSync(join(tmpdir(), "normalize-test-"));
		try {
			const file = join(dir, "cl.md");
			const src = [
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- fix bullet",
				"",
				"### Added",
				"",
				"- added bullet",
				"",
			];
			writeFileSync(file, src.join("\n"));
			execFileSync("node", [SCRIPT, "--sections", file], { stdio: "pipe" });
			const lines = readFileSync(file, "utf-8").split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			// Canonical section order: Added before Fixed.
			assert.deepEqual(lines, [
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- added bullet",
				"",
				"### Fixed",
				"",
				"- fix bullet",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
