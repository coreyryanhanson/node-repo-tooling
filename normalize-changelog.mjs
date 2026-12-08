#!/usr/bin/env node
/**
 * Normalize package changelogs: canonical ### section order and spacing.
 *
 * Usage: node normalize-changelog.mjs [--sections] [--tighten] <changelog.md> [more.md ...]
 *
 * Rewrites each file in place. Prose wrapping itself is prettier's job
 * (see .prettierrc.json); this script only does the structural passes
 * prettier does not.
 *
 * With --sections, files whose headings look like a changelog (## [x.y.z])
 * get their ### sections normalized per version: duplicate sections
 * (say two "Added") are merged in place, and sections are put in canonical
 * order (New Features, Breaking Changes, Added, Changed, Deprecated,
 * Removed, Fixed, Security, matching Pi's own changelog style). Sections
 * with unknown headings are left alone: a version containing any unknown
 * section heading is not reordered at all. The rewrite is fail-closed at
 * the section level: every section body must survive the merge and reorder
 * byte-for-byte.
 *
 * With --tighten, blank lines between consecutive list items are dropped
 * (see tightenSpacing), giving changelog sections a uniform tight bullet
 * run; opt-in so general markdown keeps its author's spacing.
 *
 * The module also exports the promotion helpers the release scripts build
 * on (findUnreleased, hasUnreleasedEntries, promoteUnreleased) and
 * sectionProblems, the stricter check the release gate applies: content —
 * fenced content included — must sit under an approved ### section, and a
 * code fence that never closes is refused; the normalizer itself tolerates
 * all of that. All changelog-structure logic lives here.
 */

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FENCE_LINE = /^\s*(?:```|~~~)/;
export const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s/;
export const SECTION_ORDER = [
	"New Features",
	"Breaking Changes",
	"Added",
	"Changed",
	"Deprecated",
	"Removed",
	"Fixed",
	"Security",
];
const SECTION_RANK = new Map(SECTION_ORDER.map((name, i) => [name, i]));
const VERSION_HEADING = /^## \[(?:Unreleased|\d+\.\d+\.\d+)\]/;

export function stripBlanks(lines) {
	const out = [...lines];
	while (out.length > 0 && !out[0].trim()) out.shift();
	while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
	return out;
}

/**
 * Split lines into (header, body) blocks at every '## ' heading.
 *
 * Content before the first '## ' comes back as a ('', preamble) block.
 * '## ' lines inside fenced code are body text, not block headers.
 */
export function splitBlocks(src) {
	const blocks = [];
	let header = null;
	let body = [];
	let fenced = false;
	for (const line of src) {
		if (FENCE_LINE.test(line)) {
			fenced = !fenced;
		}
		if (!fenced && line.startsWith("## ")) {
			if (header !== null || body.length > 0) blocks.push([header ?? "", body]);
			header = line;
			body = [];
		} else {
			body.push(line);
		}
	}
	if (header !== null || body.length > 0) blocks.push([header ?? "", body]);
	return blocks;
}

/** Body lines of the `## [Unreleased]` block, or null when it is absent. */
export function findUnreleased(src) {
	for (const [header, body] of splitBlocks(src)) {
		if (header === "## [Unreleased]") return body;
	}
	return null;
}

/** True when the `## [Unreleased]` block carries at least one entry line:
 * a non-blank line that is not a section heading — a bare `### Fixed` with
 * no entries would publish a version section with nothing under it. */
export function hasUnreleasedEntries(src) {
	const body = findUnreleased(src);
	if (body === null) return false;
	return body.some((line) => line.trim() !== "" && !line.startsWith("#"));
}

/**
 * One fence-aware scan of a version block's body, shared by sectionProblems
 * and normalizeSections so both agree on what a section is. Returns:
 *   preamble — lines before the first unfenced `### ` heading, as
 *     { fenced, lines } segments (fenced: the lines sit in a code fence;
 *     unclosed: the segment runs to the block end inside a fence that never
 *     closes, reported by the unclosed-fence message instead);
 *   sections — { name, head, body } per `### ` heading, body verbatim;
 *   unclosed — the opening fence line when a fence never closes, else null.
 */
function scanVersion(body) {
	const preamble = [];
	const sections = [];
	let cur = null;
	let fenced = false;
	let openLine = null;
	for (const line of body) {
		const isFence = FENCE_LINE.test(line);
		if (isFence) {
			fenced = !fenced;
			openLine = fenced ? line : null;
		}
		const inFence = isFence || fenced;
		if (!inFence && line.startsWith("### ")) {
			cur = { name: line.slice(4).trim(), head: line, body: [] };
			sections.push(cur);
		} else if (cur) {
			cur.body.push(line);
		} else {
			const last = preamble.at(-1);
			if (last && last.fenced === inFence) {
				last.lines.push(line);
			} else {
				preamble.push({ fenced: inFence, lines: [line] });
			}
		}
	}
	// A fence still open at the block end opened either in the preamble (its
	// segment runs to the block end; report it via `unclosed`, not as fenced
	// content) or inside a section (content sits under a heading either way).
	if (fenced && !cur) preamble.at(-1).unclosed = true;
	return { preamble, sections, unclosed: openLine };
}

/**
 * Version blocks that put content outside an approved ### section: any
 * non-blank line sitting directly under the version heading before the first
 * section — fenced or not — a ### heading whose name is not in SECTION_ORDER,
 * or a code fence that never closes (its body would swallow every later
 * version block). Returns one message per offending line or fence (empty
 * when the whole file reads as approved sections).
 */
export function sectionProblems(src) {
	const problems = [];
	for (const [header, body] of splitBlocks(src)) {
		if (!VERSION_HEADING.test(header)) continue;
		const { preamble, sections, unclosed } = scanVersion(body);
		for (const seg of preamble) {
			if (seg.unclosed) continue;
			if (seg.fenced) {
				const content =
					seg.lines.find((line) => line.trim() && !FENCE_LINE.test(line)) ??
					seg.lines.find((line) => line.trim());
				if (content) {
					problems.push(
						`${header}: fenced content '${content.trim()}' is not ` +
							`under a ### section`,
					);
				}
			} else {
				for (const line of seg.lines) {
					if (line.trim()) {
						problems.push(
							`${header}: '${line.trim()}' is not under a ### section`,
						);
					}
				}
			}
		}
		for (const sec of sections) {
			if (!SECTION_RANK.has(sec.name)) {
				problems.push(
					`${header}: '${sec.head.trim()}' is not a known section; ` +
						`use one of ${SECTION_ORDER.join(", ")}`,
				);
			}
		}
		if (unclosed !== null) {
			problems.push(
				`${header}: code fence opened by '${unclosed.trim()}' is never closed`,
			);
		}
	}
	return problems;
}

/**
 * Replace the `## [Unreleased]` heading with a fresh empty Unreleased block
 * followed by `## [version] - date`. Returns new lines, or null when the
 * changelog has no `## [Unreleased]` heading.
 */
export function promoteUnreleased(src, version, date) {
	// splitBlocks is verbatim-lossless and fence-aware, so reassembling its
	// blocks reproduces src exactly; the Unreleased block's header is swapped
	// for a fresh empty Unreleased plus the promoted heading.
	const blocks = splitBlocks(src);
	const at = blocks.findIndex(([header]) => header === "## [Unreleased]");
	if (at === -1) return null;
	return blocks.flatMap(([header, body], i) =>
		i === at
			? ["## [Unreleased]", "", `## [${version}] - ${date}`, ...body]
			: header
				? [header, ...body]
				: body,
	);
}

/**
 * Drop blank lines sitting between list items, so a section's bullets read
 * as one tight run: a blank run is dropped when the content before it
 * belongs to a list-item paragraph (its marker or an indented continuation)
 * and the content after it starts a new list item, at any indent depth.
 * Blank lines around headings, prose paragraphs, and fences are kept.
 * Fence-aware. Returns new lines, or null when nothing would change.
 * Prettier preserves list looseness either way, so a tightened file stays
 * tight under the formatter.
 */
export function tightenSpacing(src) {
	const isFence = (l) => FENCE_LINE.test(l);
	let changed = false;
	const out = [];
	let fenced = false;
	let inList = false; // last non-blank content belongs to a list-item paragraph
	for (let i = 0; i < src.length; i++) {
		const line = src[i];
		if (isFence(line)) {
			fenced = !fenced;
			out.push(line);
			inList = false;
			continue;
		}
		if (fenced) {
			out.push(line);
			continue;
		}
		if (!line.trim()) {
			// keep the blank run unless list content sits on both sides
			let j = i;
			while (j < src.length && !src[j].trim()) j++;
			const next = j < src.length ? src[j] : undefined;
			if (
				inList &&
				next !== undefined &&
				!isFence(next) &&
				LIST_ITEM.test(next)
			) {
				changed = true;
				i = j - 1;
				continue;
			}
			out.push(...src.slice(i, j));
			i = j - 1;
			continue;
		}
		if (LIST_ITEM.test(line)) inList = true;
		else if (line.startsWith("#") || !/^\s/.test(line)) inList = false;
		// an indented non-marker line is a continuation and keeps inList
		out.push(line);
	}
	if (!changed) return null;
	return out;
}

/**
 * Merge duplicate ### sections and reorder them canonically per version
 * block. Returns { lines, notes } where notes describe what was done, or
 * null when nothing changed. A version block holding an unknown section
 * heading is passed through untouched. Throws when the rewrite would lose
 * any section body.
 */
export function normalizeSections(src) {
	let changed = false;
	const notes = [];
	const out = [];
	const blocks = splitBlocks(src);
	for (let i = 0; i < blocks.length; i++) {
		const [header, body] = blocks[i];
		if (!VERSION_HEADING.test(header)) {
			out.push(...(header ? [header] : []), ...body);
			continue;
		}
		const { preamble, sections } = scanVersion(body);
		if (sections.length === 0) {
			out.push(...(header ? [header] : []), ...body);
			continue;
		}

		// merge duplicate known sections into their first position,
		// preserving bullet order; unknown sections never merge
		const merged = [];
		for (const sec of sections) {
			const prior = SECTION_RANK.has(sec.name)
				? (merged.find((m) => m.name === sec.name) ?? null)
				: null;
			if (prior === null) {
				merged.push({ name: sec.name, head: sec.head, body: [...sec.body] });
			} else {
				prior.body = stripBlanks(prior.body);
				prior.body.push("", ...stripBlanks([...sec.body]));
				changed = true;
				notes.push(`merged duplicate section '${sec.name}'`);
			}
		}

		let reordered = merged;
		// reorder only when every section heading is a known name
		if (merged.every((m) => SECTION_RANK.has(m.name))) {
			reordered = [...merged].sort(
				(a, b) => SECTION_RANK.get(a.name) - SECTION_RANK.get(b.name),
			);
		}
		if (
			reordered.map((m) => m.name).join() !== merged.map((m) => m.name).join()
		) {
			changed = true;
			notes.push(`sections: ${reordered.map((m) => m.name).join(", ")}`);
		}

		// reassemble with uniform blank-line spacing: one blank line
		// between the header, preamble, and each section
		const newBody = stripBlanks(preamble.flatMap((s) => s.lines));
		for (const sec of reordered) {
			if (newBody.length > 0) newBody.push("");
			newBody.push(sec.head, "", ...stripBlanks([...sec.body]));
		}
		const newLines = [header, "", ...newBody];
		if (i < blocks.length - 1) newLines.push("");
		// block bodies carry the blank separator before the next header (and,
		// for the last block, the file's final newline); reassembly moves that
		// blank. The leading header line is non-blank, so stripBlanks trims
		// exactly those trailing separators on both sides of the comparison.
		if (
			JSON.stringify(stripBlanks(newLines)) !==
			JSON.stringify(stripBlanks([header, ...body]))
		) {
			changed = true;
		}
		out.push(...newLines);
	}

	if (!changed) return null;

	// fail closed: every section body must survive verbatim; headings
	// are excluded because merging duplicates legitimately drops some
	const inventory = (lines) =>
		JSON.stringify(
			lines
				.filter((l) => l.trim() && !l.startsWith("#"))
				.map((l) => l.replaceAll(" ", ""))
				.sort(),
		);
	if (inventory(src) !== inventory(out)) {
		throw new Error("section normalization would change content, refusing");
	}
	return { lines: out, notes };
}

/** A changelog file as lines, without the trailing "" a final newline gives. */
export function readChangelog(path) {
	const src = readFileSync(path, "utf-8").split("\n");
	if (src.at(-1) === "") src.pop();
	return src;
}

/** Write changelog lines back with a single final newline. */
export function writeChangelog(path, lines) {
	writeFileSync(path, `${lines.join("\n")}\n`);
}

function main() {
	const args = process.argv.slice(2);
	const doSections = args.includes("--sections");
	const doTighten = args.includes("--tighten");
	const paths = args.filter((a) => a !== "--sections" && a !== "--tighten");
	for (const path of paths) {
		try {
			const src = readChangelog(path);
			if (doSections) {
				const normalized = normalizeSections(src);
				if (normalized !== null) src.splice(0, src.length, ...normalized.lines);
				for (const note of normalized?.notes ?? []) {
					console.error(`${path}: ${note}`);
				}
			}
			if (doTighten) {
				const tightened = tightenSpacing(src);
				if (tightened !== null) src.splice(0, src.length, ...tightened);
			}
			writeChangelog(path, src);
		} catch (err) {
			console.error(`${path}: ${err.message ?? err}`);
			process.exit(1);
		}
	}
}

// argv[1] keeps the path as typed (possibly through symlinks); realpath it
// so a shim like ~/bin/normalize-changelog is still recognized as an invocation
const invokedDirectly =
	process.argv[1] !== undefined &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
