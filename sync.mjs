#!/usr/bin/env node
/**
 * Sync this repo's tooling into another repository.
 *
 * Usage: node sync.mjs [--check] [target]
 *
 *   node sync.mjs             # target = cwd
 *   node sync.mjs /some/repo  # explicit target
 *   node sync.mjs --check .   # report, write nothing
 *
 * The six steps and the registry-owned vs repo-owned ownership rules are
 * specified in README.md ("What sync does"); the --check contract (exits 3
 * when anything would be written; warnings alone never fail the check) in
 * "Usage". Every check runs before anything is written, so a refused target
 * is untouched, and the run is idempotent.
 */

import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Always converged onto this repo's copy; source of truth is this repo. */
export const COPIED_FILES = [
	".prettierrc.json",
	".oxlintrc.json",
	".oxfmtrc.json",
	".markdownlint-cli2.jsonc",
];

/** The shared hook, same relative path in this repo and in targets. */
export const HOOK = join(".husky", "pre-commit");

/** Registry-owned pi-lens settings, merged into the target's file. */
export const PILENS_FILE = ".pi-lens.json";

/** Sections of this repo's package.json merged into the target's. */
const PACKAGE_KEYS = ["scripts", "devDependencies", "lint-staged"];

/** Sections whose entries the target owns; sync only adds, never rewrites. */
const REPO_OWNED_KEYS = new Set(["scripts"]);

/** Scripts targets do not receive. */
const SCRIPT_SKIP = new Set(["selftest"]);

/** Lines every target .gitignore must carry (appended when missing). */
const GITIGNORE_REQUIRED = ["node_modules/", ".husky/_"];

/** Lines every target .prettierignore must carry (appended when missing). */
const PRETTIERIGNORE_REQUIRED = ["package-lock.json"];

/** Repo-owned files that must carry these lines; missing lines are appended. */
const APPENDED_FILES = {
	".gitignore": GITIGNORE_REQUIRED,
	".prettierignore": PRETTIERIGNORE_REQUIRED,
};

/** CI caller template written to targets; the workflow logic stays in this repo. */
export const CALLER_TEMPLATE = join("templates", "ci-caller.yml");
const CALLER_TARGET = join(".github", "workflows", "ci.yml");

/**
 * A target `ci.yml` whose `uses:` names this repo's reusable workflow is sync's to
 * keep current, not hand-written CI to preserve.
 */
const CALLER_MARK =
	"coreyryanhanson/node-repo-tooling/.github/workflows/ci.yml@";

/** True when a `uses:` line calls the shared workflow (comments never count). */
function callsSharedWorkflow(source) {
	return source.split("\n").some((line) => {
		const code = line.trimStart().replace(/^-\s+/, "");
		return code.startsWith("uses:") && code.includes(CALLER_MARK);
	});
}

/**
 * First indentation run before a JSON string key, e.g. one tab; "" for
 * minified JSON, which JSON.stringify reproduces byte-identically.
 */
function detectIndent(raw) {
	const match = /^([ \t]+)"/m.exec(raw);
	return match === null ? "" : match[1];
}

/** True when dst is missing or its bytes differ from src. */
function fileDiffers(src, dst) {
	return !existsSync(dst) || !src.equals(readFileSync(dst));
}

/** The file's current contents and which required lines it is missing. */
function missingLines(path, required) {
	const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
	// split leaves a trailing "" for the file's final newline; not a line
	const lines = existing === "" ? [] : existing.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const present = new Set(lines.map((line) => line.trim()));
	return { existing, missing: required.filter((line) => !present.has(line)) };
}

function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The leading major of a version or range ("^4.0.0" → 4), or null. */
function majorOf(range) {
	const match = /^\D*?(\d+)/.exec(range);
	return match === null ? null : Number(match[1]);
}

/**
 * Sync tooling into `target` (a repo directory). Returns
 * `{ changed, warnings }`: `changed` is true when anything was (or, in
 * check mode, would be) written; `warnings` holds repo-owned entries that
 * were kept despite differing from the registry, plus advisory notes on
 * risky registry-owned overwrites (a pin that jumps a semver major).
 * `log` receives one line per action. Throws before any write when the
 * target is unusable.
 */
export function sync(target, log = () => {}, { check = false } = {}) {
	// validation first — a refused target must be left completely untouched
	if (resolve(target) === HERE) {
		throw new Error(
			`${target}: this is the tooling repo itself — sync distributes to other repos`,
		);
	}
	const targetManifestPath = join(target, "package.json");
	if (!existsSync(targetManifestPath)) {
		throw new Error(
			`${target}: no package.json — sync only configures an existing npm repo`,
		);
	}
	if (!existsSync(join(target, ".git"))) {
		throw new Error(`${target}: no .git — sync only configures a git checkout`);
	}
	const template = JSON.parse(
		readFileSync(join(HERE, "package.json"), "utf-8"),
	);
	const raw = readFileSync(targetManifestPath, "utf-8");
	let manifest;
	try {
		manifest = JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`${target}: package.json is not valid JSON (${err.message}) — nothing was changed`,
		);
	}
	if (!isObject(manifest)) {
		throw new Error(
			`${target}: package.json must contain a JSON object — nothing was changed`,
		);
	}
	for (const key of PACKAGE_KEYS) {
		if (key in manifest && !isObject(manifest[key])) {
			throw new Error(
				`${target}: package.json ${key} must be an object — nothing was changed`,
			);
		}
	}
	const indent = detectIndent(raw);
	const pilensPath = join(target, PILENS_FILE);
	let pilens = null;
	let pilensIndent = "\t";
	if (existsSync(pilensPath)) {
		const pilensRaw = readFileSync(pilensPath, "utf-8");
		try {
			pilens = JSON.parse(pilensRaw);
		} catch (err) {
			throw new Error(
				`${target}: ${PILENS_FILE} is not valid JSON (${err.message}) — nothing was changed`,
			);
		}
		if (!isObject(pilens)) {
			throw new Error(
				`${target}: ${PILENS_FILE} must contain a JSON object — nothing was changed`,
			);
		}
		pilensIndent = detectIndent(pilensRaw);
	}
	// the template always exists in the checkout, so only an install omission
	// can make this read fail — that must be a loud error, not a silent no-op
	// merge on an installed copy whose pack list dropped the file
	const pilensTemplate = JSON.parse(
		readFileSync(join(HERE, PILENS_FILE), "utf-8"),
	);

	const actions = [];
	const warnings = [];
	let manifestChanged = false;
	let lockStale = false;

	for (const file of COPIED_FILES) {
		const source = readFileSync(join(HERE, file));
		const destination = join(target, file);
		if (fileDiffers(source, destination)) {
			actions.push(`copy ${file}`);
			if (!check) copyFileSync(join(HERE, file), destination);
		}
	}

	const hookSource = readFileSync(join(HERE, HOOK));
	const hookDestination = join(target, HOOK);
	const hookMode = existsSync(hookDestination)
		? statSync(hookDestination).mode & 0o111
		: 0;
	if (fileDiffers(hookSource, hookDestination) || hookMode === 0) {
		actions.push(`copy ${HOOK} (executable)`);
		if (!check) {
			mkdirSync(join(target, ".husky"), { recursive: true });
			copyFileSync(join(HERE, HOOK), hookDestination);
			chmodSync(hookDestination, 0o755);
		}
	}

	// the CI caller is written when absent; when the target's file calls the
	// shared workflow, sync owns only its `uses:` ref line — the ref is the
	// only part that changes between template releases, and the rest of the
	// file (the `with:` setup inputs) belongs to the target. A target's own
	// workflow is kept with a warning: hand-written CI is never overwritten.
	const callerSource = readFileSync(join(HERE, CALLER_TEMPLATE), "utf-8");
	const callerPath = join(target, CALLER_TARGET);
	const existingCaller = existsSync(callerPath)
		? readFileSync(callerPath, "utf-8")
		: null;
	if (existingCaller === null) {
		actions.push(`add ${CALLER_TARGET} (shared CI caller)`);
		if (!check) {
			mkdirSync(dirname(callerPath), { recursive: true });
			writeFileSync(callerPath, callerSource);
		}
	} else if (callsSharedWorkflow(existingCaller)) {
		const usesLine = existingCaller.split("\n").find(callsSharedWorkflow);
		const templateLine = callerSource.split("\n").find(callsSharedWorkflow);
		if (usesLine !== templateLine) {
			actions.push(`update ${CALLER_TARGET} (shared CI caller ref)`);
			if (!check)
				writeFileSync(
					callerPath,
					existingCaller.replace(usesLine, templateLine),
				);
		}
	} else {
		warnings.push(
			`${CALLER_TARGET}: repo has its own workflow, kept — ` +
				`delete it to adopt the shared CI caller`,
		);
	}
	const workflowsDir = join(target, ".github", "workflows");
	if (existsSync(workflowsDir)) {
		const others = readdirSync(workflowsDir).filter(
			(name) =>
				(name.endsWith(".yml") || name.endsWith(".yaml")) && name !== "ci.yml",
		);
		// informational, not drift: nothing the target does clears it, so it
		// must not pollute the warnings channel the audit loop acts on
		if (others.length > 0) {
			log(
				`note: .github/workflows also has ${others.join(", ")} — ` +
					`they run alongside .github/workflows/ci.yml; if one ` +
					`only duplicates its lint/test jobs, remove it`,
			);
		}
	}

	for (const key of PACKAGE_KEYS) {
		const wanted = template[key] ?? {};
		manifest[key] ??= {};
		for (const [name, value] of Object.entries(wanted)) {
			if (key === "scripts" && SCRIPT_SKIP.has(name)) continue;
			const current = manifest[key][name];
			if (!(name in manifest[key])) {
				manifest[key][name] = value;
				manifestChanged = true;
				if (key === "devDependencies") lockStale = true;
				actions.push(`add ${key}.${name} = ${JSON.stringify(value)}`);
			} else if (JSON.stringify(current) !== JSON.stringify(value)) {
				if (REPO_OWNED_KEYS.has(key)) {
					warnings.push(
						`${key}.${name}: repo has ${JSON.stringify(current)}, ` +
							`tooling ships ${JSON.stringify(value)} — repo script kept`,
					);
				} else {
					manifest[key][name] = value;
					manifestChanged = true;
					if (key === "devDependencies") {
						lockStale = true;
						const from = majorOf(current);
						if (from !== null && from !== majorOf(value)) {
							warnings.push(
								`${key}.${name}: ${JSON.stringify(current)} → ` +
									`${JSON.stringify(value)} crosses a semver major — ` +
									`run the target's tests under the new pin before adopting`,
							);
						}
					}
					actions.push(`update ${key}.${name} = ${JSON.stringify(value)}`);
				}
			}
		}
	}

	// sync rewrites pins but never the lockfile; without this hint an audit
	// reports "in sync" while the target's next `npm ci` fails
	if (lockStale && existsSync(join(target, "package-lock.json"))) {
		warnings.push(
			"package-lock.json: devDependencies pins changed — " +
				"run npm install to refresh it",
		);
	}

	// The copied hook must activate on the target's next npm install, so the
	// target's prepare must install husky — enforced here rather than via the
	// template, so it holds whatever the tooling manifest itself carries.
	const prepare = manifest.scripts.prepare;
	if (prepare === undefined) {
		manifest.scripts.prepare = "husky";
		manifestChanged = true;
		actions.push(`add scripts.prepare = "husky"`);
	} else if (typeof prepare === "string" && !prepare.includes("husky")) {
		const updated = `${prepare} && husky`;
		manifest.scripts.prepare = updated;
		manifestChanged = true;
		actions.push(`update scripts.prepare = ${JSON.stringify(updated)}`);
	} else if (typeof prepare !== "string") {
		warnings.push(
			`scripts.prepare: repo has ${JSON.stringify(prepare)} — ` +
				`not a string, kept`,
		);
	}

	let pilensChanged = false;
	if (pilens === null) {
		pilens = structuredClone(pilensTemplate);
		pilensChanged = true;
		actions.push(`add ${PILENS_FILE}`);
	} else {
		for (const [key, wanted] of Object.entries(pilensTemplate)) {
			if (!isObject(wanted)) {
				if (JSON.stringify(pilens[key]) !== JSON.stringify(wanted)) {
					pilens[key] = wanted;
					pilensChanged = true;
					actions.push(
						`update ${PILENS_FILE} ${key} = ${JSON.stringify(wanted)}`,
					);
				}
				continue;
			}
			if (!isObject(pilens[key])) pilens[key] = {};
			for (const [name, value] of Object.entries(wanted)) {
				if (JSON.stringify(pilens[key][name]) !== JSON.stringify(value)) {
					pilens[key][name] = value;
					pilensChanged = true;
					actions.push(
						`update ${PILENS_FILE} ${key}.${name} = ${JSON.stringify(value)}`,
					);
				}
			}
		}
	}

	const appends = [];
	for (const [file, required] of Object.entries(APPENDED_FILES)) {
		const path = join(target, file);
		const { existing, missing } = missingLines(path, required);
		if (missing.length > 0) {
			appends.push({ path, existing, missing });
			for (const line of missing) actions.push(`append ${file}: ${line}`);
		}
	}

	if (!check && manifestChanged) {
		writeFileSync(
			targetManifestPath,
			`${JSON.stringify(manifest, null, indent)}\n`,
		);
	}
	if (!check && pilensChanged) {
		writeFileSync(
			pilensPath,
			`${JSON.stringify(pilens, null, pilensIndent)}\n`,
		);
	}
	if (!check) {
		for (const { path, existing, missing } of appends) {
			const separator = existing.endsWith("\n") || existing === "" ? "" : "\n";
			writeFileSync(path, `${existing}${separator}${missing.join("\n")}\n`);
		}
	}

	for (const action of actions) log(check ? `would ${action}` : action);
	for (const warning of warnings) log(`warning: ${warning}`);
	const changed = actions.length > 0;
	if (check) {
		log(
			changed
				? `${target}: would change — run sync to apply`
				: `${target}: in sync`,
		);
	} else {
		log(`${target}: ${changed ? "synced" : "in sync"}`);
	}
	return { changed, warnings };
}

// argv[1] keeps the path as typed (possibly through symlinks); realpath it
// so a shim like ~/bin/sync is still recognized as an invocation
const invokedDirectly =
	process.argv[1] !== undefined &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
	const args = process.argv.slice(2);
	for (const arg of args) {
		if (arg.startsWith("-") && arg !== "--check") {
			// a typo'd --check must fail loudly, not silently run a write pass
			console.error(`unknown option: ${arg}`);
			process.exit(2);
		}
	}
	const check = args.includes("--check");
	const target = args.find((arg) => !arg.startsWith("--")) ?? process.cwd();
	try {
		const result = sync(target, (line) => console.log(line), { check });
		if (check && result.changed) {
			// 3 = drift, distinct from 1 = error, so audits can trust the code
			process.exit(3);
		}
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}
