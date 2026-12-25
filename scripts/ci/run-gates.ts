/**
 * Runs the root lint gates side by side, for scripts/ci-gate.sh:
 *
 *   bun scripts/ci/run-gates.ts [<leg>]
 *
 * The gates only read the tree, so their order does not matter. Each one's
 * output is held back and printed in one piece when it ends. Every gate runs
 * even after one fails, and the failed ones are named at the end, so one run
 * shows everything there is to fix.
 *
 * GATE_CONCURRENCY sets how many run at once (default: half the cores, at most
 * four). A gate also waits until the gates already running leave it enough of
 * the memory that was free at the start: the dead-code gate alone takes over
 * 4 GB, and the kernel kills what does not fit.
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { usableMemoryMb } from '../usable-memory';
import { LINT_LEGS, ROOT_GATES, gateCommand, gatesOf, type RootGate } from './gates';

/** What a gate that states no `memoryMb` may take. */
const DEFAULT_GATE_MB = 1_000;

export interface GateResult {
	readonly gate: RootGate;
	readonly status: number;
	readonly output: string;
	readonly seconds: number;
}

export interface GateRun {
	readonly concurrency: number;
	/** The memory all running gates may take together. */
	readonly memoryMb: number;
	run(gate: RootGate): Promise<GateResult>;
	onDone(result: GateResult): void;
}

/**
 * Runs every gate and resolves to the results in list order. Gates start in
 * list order too, except that one that does not fit yet lets a smaller one
 * behind it go first. A gate that could never fit runs on its own.
 */
export async function runGates(
	gates: readonly RootGate[],
	{ concurrency, memoryMb, run, onDone }: GateRun
): Promise<GateResult[]> {
	const waiting = [...gates];
	const running = new Map<RootGate, Promise<void>>();
	const results = new Map<RootGate, GateResult>();
	const need = (gate: RootGate) => gate.memoryMb ?? DEFAULT_GATE_MB;
	const fits = (gate: RootGate) => {
		if (running.size === 0) return true;
		const taken = [...running.keys()].reduce((sum, other) => sum + need(other), 0);
		return running.size < concurrency && taken + need(gate) <= memoryMb;
	};
	while (waiting.length > 0 || running.size > 0) {
		const next = waiting.findIndex(fits);
		const [gate] = next === -1 ? [] : waiting.splice(next, 1);
		if (gate) {
			running.set(
				gate,
				run(gate).then((result) => {
					running.delete(gate);
					results.set(gate, result);
					onDone(result);
				})
			);
			continue;
		}
		await Promise.race(running.values());
	}
	return gates.map((gate) => results.get(gate)!);
}

/** Runs one gate from the repository root, with its output held back. */
export function spawnGate(root: string, gate: RootGate): Promise<GateResult> {
	const [command = '', ...args] = gateCommand(gate);
	const started = performance.now();
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		const finish = (status: number, note = '') =>
			resolve({
				gate,
				status,
				output: Buffer.concat(chunks).toString('utf8') + note,
				seconds: (performance.now() - started) / 1000,
			});
		// Its own stdin would let a gate swallow the terminal's.
		const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
		child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
		child.once('error', (error) => finish(1, `could not start: ${error.message}\n`));
		child.once('close', (code, signal) => finish(code ?? 1, signal ? `killed by ${signal}\n` : ''));
	});
}

async function main(only: string | undefined): Promise<number> {
	const leg = LINT_LEGS.find((name) => name === only);
	if (only && !leg) {
		console.error(`usage: bun scripts/ci/run-gates.ts [${LINT_LEGS.join('|')}]`);
		return 2;
	}
	const root = join(import.meta.dirname, '../..');
	const gates = leg ? gatesOf(leg) : ROOT_GATES;
	const results = await runGates(gates, {
		concurrency:
			Number(process.env['GATE_CONCURRENCY']) ||
			Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))),
		memoryMb: usableMemoryMb(),
		run: (gate) => spawnGate(root, gate),
		onDone: ({ gate, status, output, seconds }) =>
			process.stdout.write(
				`\n== ci-gate: ${gateCommand(gate).join(' ')} (${seconds.toFixed(1)}s${status === 0 ? '' : `, FAILED with ${status}`})\n${output}`
			),
	});
	const failed = results.filter(({ status }) => status !== 0);
	if (failed.length === 0) return 0;
	console.error(`\nci-gate: ${failed.length} of ${results.length} gates failed:`);
	for (const { gate } of failed) console.error(`  ${gateCommand(gate).join(' ')}`);
	return 1;
}

if (import.meta.main) process.exitCode = await main(process.argv[2]);
