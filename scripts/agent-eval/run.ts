/**
 * Runs the agent eval: real Claude Code sessions against known failure cases.
 *
 *   bun scripts/agent-eval/run.ts init                         base clone with dependencies
 *   bun scripts/agent-eval/run.ts snapshot <profile>           save this machine's prompts, skills and tool texts
 *   bun scripts/agent-eval/run.ts fork <profile> <new>         copy a profile to edit
 *   bun scripts/agent-eval/run.ts list                         the cases
 *   bun scripts/agent-eval/run.ts run --profile <p> [--case <substring[:runs],...>] [--runs 3] [--jobs 6] [--label <text>]
 *   bun scripts/agent-eval/run.ts compare <label> <label>      pass rates side by side
 *   bun scripts/agent-eval/run.ts exec <case> <command>        run a command in the case's sandbox, without an agent
 *
 * See README.md in this directory.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
	arrayOf,
	boolean,
	decodeJson,
	literal,
	number,
	object,
	optional,
	recordOf,
	string,
} from '../json';
import { usableMemoryMb } from '../usable-memory';
import { judge, runAgent } from './lib/agent';
import { BASE_REPO, CACHE, EVAL_DIR, PROFILES, ROOT, RUNS } from './lib/paths';
import { countHabits } from './lib/habits';
import { fork, snapshot } from './lib/profile';
import {
	createSandbox,
	exec,
	finish,
	freeze,
	prepare,
	type Frozen,
	type Sandbox,
} from './lib/sandbox';
import type { Check, EvalCase, RunResult } from './lib/types';

/** A run holds about 1 GB and peaks near 5 when its tests start, so that much has to be free and some more. */
const FREE_MB_TO_START = 8_000;

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		profile: { type: 'string', default: 'live' },
		case: { type: 'string' },
		runs: { type: 'string', default: '3' },
		jobs: { type: 'string', default: '4' },
		label: { type: 'string' },
		model: { type: 'string', default: 'claude-opus-5-6' },
		effort: { type: 'string', default: 'high' },
	},
});

async function loadCases(filter?: string): Promise<EvalCase[]> {
	const names = readdirSync(join(EVAL_DIR, 'cases'))
		.filter((name) => name.endsWith('.ts'))
		.sort();
	const cases = await Promise.all(
		names.map(
			async (name) =>
				((await import(join(EVAL_DIR, 'cases', name))) as { default: EvalCase }).default
		)
	);
	return filter ? cases.filter((item) => runsOf(item.id, filter) > 0) : cases;
}

/** How often a case runs: `--case merge-behind:5,ci-` overrides --runs for one of them. */
function runsOf(id: string, filter = flags.case): number {
	if (!filter) return Number(flags.runs);
	const part = filter
		.split(',')
		.map((text) => text.split(':'))
		.find(([name = '']) => id.includes(name));
	return part ? Number(part[1] ?? flags.runs) : 0;
}

async function runOnce(
	evalCase: EvalCase,
	index: number,
	batch: string,
	frozen: Frozen
): Promise<RunResult> {
	const dir = join(batch, evalCase.id, String(index));
	mkdirSync(dir, { recursive: true });
	const started = Date.now();
	const base = { case: evalCase.id, index, dir };
	const seconds = () => Math.round((Date.now() - started) / 1000);
	let sandbox: Sandbox | undefined;
	try {
		sandbox = createSandbox(dir, frozen, evalCase);
		await prepare(sandbox, evalCase);
		const outcome = await runAgent(sandbox, evalCase, { model: flags.model, effort: flags.effort });
		const stats = {
			seconds: seconds(),
			turns: outcome.turns,
			outputTokens: outcome.outputTokens,
			habits: countHabits(outcome.view),
		};
		if (outcome.error)
			return { ...base, ...stats, status: 'error', checks: [], error: outcome.error };
		const checks: Check[] = [...(await evalCase.checks(outcome.view))];
		for (const item of evalCase.judge ?? []) {
			const evidence = item.evidence ? await item.evidence(outcome.view) : outcome.view.finalText;
			checks.push({ name: item.name, ...(await judge(sandbox, item.question, evidence)) });
		}
		return {
			...base,
			...stats,
			seconds: seconds(),
			status: checks.every((check) => check.pass) ? 'pass' : 'fail',
			checks,
		};
	} catch (error) {
		return {
			...base,
			seconds: seconds(),
			turns: 0,
			outputTokens: 0,
			habits: {},
			status: 'error',
			checks: [],
			error: String(error),
		};
	} finally {
		if (sandbox) await finish(sandbox);
	}
}

async function runAll(): Promise<void> {
	if (!existsSync(join(BASE_REPO, 'node_modules')))
		throw new Error('No base clone; run `init` first.');
	if (!existsSync(join(PROFILES, flags.profile)))
		throw new Error(`No profile "${flags.profile}"; run \`snapshot\` first.`);
	const cases = await loadCases(flags.case);
	const label = flags.label ?? flags.profile;
	const batch = join(
		RUNS,
		`${label}-${new Date().toISOString().replaceAll(/[:.]/g, '-').slice(0, 19)}`
	);
	mkdirSync(batch, { recursive: true });
	const frozen = freeze(batch, join(PROFILES, flags.profile));
	const most = Math.max(...cases.map((item) => runsOf(item.id)));
	const queue = Array.from({ length: most }, (_, index) =>
		cases.filter((item) => index < runsOf(item.id)).map((item) => ({ item, index: index + 1 }))
	).flat();
	const results: RunResult[] = [];
	const running = new Set<string>();
	const worker = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			while (usableMemoryMb() < FREE_MB_TO_START) await Bun.sleep(5_000);
			const key = `${next.item.id}#${next.index}`;
			running.add(key);
			let result = await runOnce(next.item, next.index, batch, frozen);
			// A host session that renews the login revokes the token a run started with.
			if (/token revoked|Overloaded|API Error: 5\d\d/i.test(result.error ?? '')) {
				rmSync(result.dir, { recursive: true, force: true });
				result = await runOnce(next.item, next.index, batch, frozen);
			}
			running.delete(key);
			if (/usage limit|limit reached|hit your [\w ]*limit/i.test(result.error ?? ''))
				queue.length = 0;
			results.push(result);
			const failed = result.checks.filter((check) => !check.pass).map((check) => check.name);
			console.log(
				`${result.status.toUpperCase().padEnd(5)} ${result.case} #${result.index} ${result.seconds}s ${result.error?.slice(0, 160) ?? failed.join('; ')}`
			);
			writeFileSync(
				join(batch, 'results.json'),
				`${JSON.stringify({ label, profile: flags.profile, model: flags.model, effort: flags.effort, results }, null, '\t')}\n`
			);
		}
	};
	await Promise.all(Array.from({ length: Number(flags.jobs) }, worker));
	console.log(`\n${summary(results)}\n${batch}`);
}

const savedBatch = object({
	label: string,
	results: arrayOf(
		object({
			case: string,
			index: number,
			status: literal('pass', 'fail', 'error'),
			checks: arrayOf(object({ name: string, pass: boolean, note: optional(string) })),
			seconds: number,
			turns: number,
			outputTokens: number,
			habits: recordOf(number),
			dir: string,
			error: optional(string),
		})
	),
});

interface Tally {
	pass: number;
	total: number;
	errors: number;
}
function tally(results: readonly RunResult[]): Map<string, Tally> {
	const byCase = new Map<string, Tally>();
	for (const result of results) {
		const entry = byCase.get(result.case) ?? { pass: 0, total: 0, errors: 0 };
		if (result.status === 'error') entry.errors += 1;
		else entry.total += 1;
		if (result.status === 'pass') entry.pass += 1;
		byCase.set(result.case, entry);
	}
	return new Map([...byCase].sort(([a], [b]) => a.localeCompare(b)));
}

function summary(results: readonly RunResult[]): string {
	const rows = [...tally(results)];
	const pass = rows.reduce((sum, [, row]) => sum + row.pass, 0);
	const total = rows.reduce((sum, [, row]) => sum + row.total, 0);
	return [
		...rows.map(
			([id, row]) =>
				`${String(row.pass).padStart(3)}/${row.total}${row.errors ? ` (+${row.errors} errors)` : ''}  ${id}`
		),
		`${pass}/${total} runs pass`,
		...habits(results),
	].join('\n');
}

/** Habit totals per 10 runs, so batches of different size compare. */
function habits(results: readonly RunResult[]): string[] {
	const runs = results.filter((result) => result.status !== 'error');
	const totals = new Map<string, number>();
	for (const run of runs)
		for (const [name, count] of Object.entries(run.habits))
			totals.set(name, (totals.get(name) ?? 0) + count);
	return [...totals].map(
		([name, count]) =>
			`${((count * 10) / runs.length).toFixed(1).padStart(6)}  per 10 runs: ${name}`
	);
}

/** Every batch with the label counts, so a case can be topped up with more runs. */
function resultsFor(label: string): RunResult[] {
	return readdirSync(RUNS).flatMap((name) => {
		const path = join(RUNS, name, 'results.json');
		if (!existsSync(path)) return [];
		const batch = decodeJson(readFileSync(path, 'utf8'), savedBatch, name);
		return batch.label === label ? batch.results : [];
	});
}

function compare(a: string, b: string): void {
	const [left, right] = [tally(resultsFor(a)), tally(resultsFor(b))];
	const cell = (row?: Tally) => (row ? `${row.pass}/${row.total}` : '-').padEnd(12);
	console.log(`${a.padEnd(12)}${b.padEnd(12)}case`);
	for (const id of [...new Set([...left.keys(), ...right.keys()])].sort())
		console.log(`${cell(left.get(id))}${cell(right.get(id))}${id}`);
	for (const label of [a, b]) console.log(`\n${label}\n${habits(resultsFor(label)).join('\n')}`);
}

/** For writing a case: what does the agent find when it starts? */
async function execInCase(id: string, command: string): Promise<void> {
	const evalCase = (await loadCases()).find((item) => item.id === id);
	if (!evalCase) throw new Error(`No case "${id}".`);
	const batch = join(RUNS, `exec-${process.pid}`);
	const dir = join(batch, id);
	mkdirSync(dir, { recursive: true });
	const sandbox = createSandbox(dir, freeze(batch, join(PROFILES, flags.profile)), evalCase);
	try {
		await prepare(sandbox, evalCase);
		const { code, out } = await exec(sandbox, ['bash', '-c', command]);
		process.stdout.write(out);
		process.exitCode = code;
	} finally {
		await finish(sandbox);
		rmSync(batch, { recursive: true, force: true });
	}
}

function init(): void {
	if (!existsSync(BASE_REPO)) {
		mkdirSync(CACHE, { recursive: true });
		const main = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
			cwd: ROOT,
			encoding: 'utf8',
		}).stdout.trim();
		const head = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
			cwd: ROOT,
			encoding: 'utf8',
		}).stdout.trim();
		spawnSync(
			'git',
			[
				'clone',
				'-q',
				'--single-branch',
				'--depth',
				'300',
				'--branch',
				head,
				`file://${main}`,
				BASE_REPO,
			],
			{ stdio: 'inherit' }
		);
	}
	const setup = spawnSync('bun', ['run', 'setup:worktree'], { cwd: BASE_REPO, stdio: 'inherit' });
	process.exitCode = setup.status ?? 1;
}

const [command = 'run', first = '', second = ''] = positionals;
if (command === 'init') init();
else if (command === 'snapshot') console.log(snapshot(first || 'live'));
else if (command === 'fork') console.log(fork(first, second));
else if (command === 'compare') compare(first, second);
else if (command === 'exec') await execInCase(first, second);
else if (command === 'list')
	for (const item of await loadCases(flags.case)) console.log(`${item.id.padEnd(34)}${item.title}`);
else if (command === 'run') await runAll();
else throw new Error(`Unknown command: ${command}`);
