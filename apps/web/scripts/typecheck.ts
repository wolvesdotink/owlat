/**
 * Checks the web app's types with vue-tsc, for this workspace's `typecheck`
 * script. Locally (and in CI when `OWLAT_WEB_TYPECHECK_INCREMENTAL=1` is set
 * with a cached build info) it starts from the build info of the last run, so
 * only changed files and what depends on them are checked again. Plain CI and
 * `--full` run `nuxt typecheck`.
 *
 * The first edit to a file still costs about a full check: until then the build
 * info has no hash of the types the file exports, so vue-tsc has to assume that
 * they changed. Later edits that keep those types are the fast ones.
 *
 * Every checkout on the machine shares a copy of the build info, so the first
 * run in a new worktree starts warm too. The build info lists a content hash for
 * every file, the compiler options and the TypeScript and vue-tsc versions, and
 * vue-tsc checks again whatever does not match: a copy from another branch costs
 * time, never a missed error. Its paths are relative to its own directory, so it
 * has to sit at the same place in every checkout.
 */
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';

const FILE = 'vue-tsc.tsbuildinfo';

export interface TypecheckRun {
	/** The web workspace. */
	readonly web: string;
	/** Directory that every checkout on this machine shares. */
	readonly shared: string;
	readonly full: boolean;
	/** Runs a command in the web workspace and returns its exit status. */
	run(command: string, args: readonly string[]): number;
}

/** Puts a file in place in one step, so another run never reads half of it. */
function replace(from: string, to: string): void {
	const partial = `${to}.${process.pid}`;
	mkdirSync(dirname(to), { recursive: true });
	copyFileSync(from, partial);
	renameSync(partial, to);
}

/**
 * Nuxt writes this checkout's absolute path into a few of the types it
 * generates, and one of them declares globals. Left as they are, they would
 * differ in every checkout, and one changed global file makes vue-tsc check
 * everything again.
 */
function makeTypesPortable(web: string): void {
	const types = join(web, '.nuxt/types');
	if (!existsSync(types)) return;
	const root = join(web, '../..');
	for (const name of readdirSync(types)) {
		if (!name.endsWith('.d.ts')) continue;
		const text = readFileSync(join(types, name), 'utf8');
		const portable = text.replaceAll(`${root}/`, `${relative(types, root)}/`);
		if (portable !== text) writeFileSync(join(types, name), portable);
	}
}

/**
 * Turns the build info of a failed run into one that says its files with errors
 * have not been checked yet, so the next run finds each error in the source
 * instead of repeating it from here. Returns false when it lists no such file:
 * vue-tsc then stopped before it had checked the types.
 *
 * In `semanticDiagnosticsPerFile`, `[file, errors]` is a file with errors and a
 * bare `file` one that is still to be checked.
 */
function forgetErrors(file: string): boolean {
	try {
		const info: unknown = JSON.parse(readFileSync(file, 'utf8'));
		if (typeof info !== 'object' || !info || !('semanticDiagnosticsPerFile' in info)) return false;
		const listed: unknown = info.semanticDiagnosticsPerFile;
		if (!Array.isArray(listed) || listed.length === 0) return false;
		info.semanticDiagnosticsPerFile = listed.map((entry: unknown) =>
			Array.isArray(entry) ? entry[0] : entry
		);
		writeFileSync(file, JSON.stringify(info));
		return true;
	} catch {
		return false;
	}
}

export function typecheck({ web, shared, full, run }: TypecheckRun): number {
	if (full) return run('nuxt', ['typecheck']);

	const prepared = run('nuxt', ['prepare']);
	if (prepared !== 0) return prepared;
	makeTypesPortable(web);

	const own = join(web, 'node_modules/.cache/typecheck', FILE);
	const common = join(shared, FILE);
	// vue-tsc writes to a file of this run's own, so a killed run leaves nothing.
	const next = join(dirname(own), `run-${process.pid}.tsbuildinfo`);
	mkdirSync(dirname(own), { recursive: true });
	const start = [own, common].find((file) => existsSync(file));
	if (start) copyFileSync(start, next);
	try {
		const status = run('vue-tsc', ['--noEmit', '--incremental', '--tsBuildInfoFile', next]);
		if (status !== 0) {
			if (forgetErrors(next)) renameSync(next, own);
			return status;
		}
		renameSync(next, own);
	} finally {
		rmSync(next, { force: true });
	}
	try {
		replace(own, common);
	} catch (error) {
		// Only the next worktree's first run is slower for it.
		console.warn(`typecheck: could not share the build info: ${String(error)}`);
	}
	return 0;
}

/** Whether a CLI run should bypass incremental build info and run plain `nuxt typecheck`. */
export function useFullTypecheck(
	env: Readonly<Record<string, string | undefined>>,
	argv: readonly string[]
): boolean {
	if (argv.includes('--full')) return true;
	if (!env['CI']) return false;
	return env['OWLAT_WEB_TYPECHECK_INCREMENTAL'] !== '1';
}

if (import.meta.main) {
	const web = join(import.meta.dirname, '..');
	process.exitCode = typecheck({
		web,
		// Turbo hides XDG_CACHE_HOME from tasks, so a run through it would look elsewhere.
		shared: join(homedir(), '.cache/owlat-typecheck'),
		full: useFullTypecheck(process.env, process.argv),
		run: (command, args) => {
			const { status, signal, error } = spawnSync(command, args, {
				cwd: web,
				stdio: 'inherit',
				// What `nuxt typecheck` generates its types with.
				env: { ...process.env, NODE_ENV: process.env['NODE_ENV'] || 'production' },
			});
			if (error) throw error;
			if (signal) console.error(`typecheck: ${command} was killed by ${signal}`);
			return status ?? 1;
		},
	});
}
