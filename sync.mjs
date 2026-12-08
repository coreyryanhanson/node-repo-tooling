#!/usr/bin/env node
/**
 * Sync this repo's tooling into another repository.
 *
 * Usage: node sync.mjs [--check] [target]
 *
 *   node /root/node-repo-tooling/sync.mjs             # target = cwd
 *   node /root/node-repo-tooling/sync.mjs /root/tbox  # explicit target
 *   node /root/node-repo-tooling/sync.mjs --check .   # report, write nothing
 *
 * What it does:
 *
 * 1. Copies the tool configs listed in COPIED_FILES whose contents differ —
 *    this repo is the single source of truth for those files; per-repo
 *    overrides are exactly what sync exists to eliminate.
 * 2. Copies .husky/pre-commit (creating .husky/ if needed) and makes it
 *    executable.
 * 3. Merges the PACKAGE_KEYS sections of this repo's package.json into the
 *    target's. devDependencies and lint-staged are registry-owned: missing
 *    entries are added, existing entries are overwritten with the pinned
 *    value, and entries only the target has are left alone — bumping a pin
 *    here and re-running sync converges every repo. scripts are repo-owned:
 *    missing ones are added, existing ones are kept with a warning, except
 *    that a prepare script without husky gains `&& husky` so the copied
 *    hook actually installs on the target's next npm install.
 * 4. Merges .pi-lens.json: the format switch is registry-owned (pi-lens
 *    auto-format must never fight the oxfmt chain sync installs), while
 *    everything else in the target's file — rules, ignore — is repo-owned
 *    and left alone.
 * 5. Makes sure the target's .gitignore and .prettierignore carry the lines
 *    in APPENDED_FILES; appends missing lines, creating the files if absent.
 *    Unlike the copied configs these two stay repo-owned — ignore lists are
 *    genuinely per-repo — so sync only ever adds the required lines.
 * 6. Writes the shared CI caller to .github/workflows/ci.yml when the target
 *    has none. A target's own workflow is kept with a warning — hand-written
 *    CI is never overwritten — and other workflow files are reported since
 *    they run alongside the caller. The CI logic itself lives in this repo's
 *    .github/workflows/ci.yml, so fixes and pin bumps reach every calling
 *    repo on its next run without a re-sync.
 *
 * The target must be an existing npm repo inside a git checkout. Every
 * check runs before anything is written, so a refused target is untouched.
 * The run is idempotent: a second run on an in-sync target changes nothing
 * and exits 0. Tooling-only scripts (SCRIPT_SKIP) are not given to targets.
 * The devDependency versions pinned here are the version registry: bump
 * them here, then re-run sync in every repo. With --check the same
 * computation runs, nothing is written, and the CLI exits 1 when anything
 * would be written (warnings alone do not fail the check).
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
const COPIED_FILES = [
	".prettierrc.json",
	".oxlintrc.json",
	".oxfmtrc.json",
	".markdownlint-cli2.jsonc",
];

/** The shared hook, same relative path in this repo and in targets. */
const HOOK = join(".husky", "pre-commit");

/** Registry-owned pi-lens settings, merged into the target's file. */
const PILENS_FILE = ".pi-lens.json";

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
const CALLER_TEMPLATE = join("templates", "ci-caller.yml");
const CALLER_TARGET = join(".github", "workflows", "ci.yml");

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

/**
 * Sync tooling into `target` (a repo directory). Returns
 * `{ changed, warnings }`: `changed` is true when anything was (or, in
 * check mode, would be) written; `warnings` holds repo-owned entries that
 * were kept despite differing from the registry. `log` receives one line
 * per action. Throws before any write when the target is unusable.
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
	const pilensTemplatePath = join(HERE, PILENS_FILE);
	const pilensTemplate = existsSync(pilensTemplatePath)
		? JSON.parse(readFileSync(pilensTemplatePath, "utf-8"))
		: null;

	const actions = [];
	const warnings = [];
	let manifestChanged = false;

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

	// the CI caller is written when absent; a target's own workflow is kept
	// with a warning — hand-written CI is never overwritten
	const callerSource = readFileSync(join(HERE, CALLER_TEMPLATE), "utf-8");
	const callerPath = join(target, CALLER_TARGET);
	if (!existsSync(callerPath)) {
		actions.push(`add ${CALLER_TARGET} (shared CI caller)`);
		if (!check) {
			mkdirSync(dirname(callerPath), { recursive: true });
			writeFileSync(callerPath, callerSource);
		}
	} else if (readFileSync(callerPath, "utf-8") !== callerSource) {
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
		if (others.length > 0) {
			warnings.push(
				`.github/workflows also has ${others.join(", ")} — ` +
					`they run alongside the shared CI caller`,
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
				actions.push(`add ${key}.${name} = ${JSON.stringify(value)}`);
			} else if (JSON.stringify(current) !== JSON.stringify(value)) {
				if (REPO_OWNED_KEYS.has(key)) {
					if (name === "prepare" && typeof current === "string") {
						// the only requirement on prepare is that it installs husky,
						// so the copied hook becomes active on the next npm install;
						// a prepare that already does is in sync, whatever else it runs
						if (!current.includes("husky")) {
							const updated = `${current} && husky`;
							manifest[key][name] = updated;
							manifestChanged = true;
							actions.push(
								`update scripts.prepare = ${JSON.stringify(updated)}`,
							);
						}
					} else {
						warnings.push(
							`${key}.${name}: repo has ${JSON.stringify(current)}, ` +
								`tooling ships ${JSON.stringify(value)} — repo script kept`,
						);
					}
				} else {
					manifest[key][name] = value;
					manifestChanged = true;
					actions.push(`update ${key}.${name} = ${JSON.stringify(value)}`);
				}
			}
		}
	}

	let pilensChanged = false;
	if (pilensTemplate !== null) {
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
			process.exit(1);
		}
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}
