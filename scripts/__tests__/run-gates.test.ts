/**
 * scripts/ci/run-gates.ts runs the root lint gates side by side. These cases
 * hold each gate open and end it by hand, so what starts when is checked
 * without a clock: the two limits, that a failure stops nothing, and that a
 * gate's exit status and output reach the result.
 */
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { RootGate } from '../ci/gates';
import { type GateResult, runGates, spawnGate } from '../ci/run-gates';

const gate = (name: string, memoryMb?: number): RootGate => ({ name, paths: [], memoryMb });

/** Starts `gates` and lets the test see which run and end them one by one. */
function start(gates: RootGate[], limits: { concurrency: number; memoryMb: number }) {
	const open = new Map<string, (result: GateResult) => void>();
	const done: string[] = [];
	const results = runGates(gates, {
		...limits,
		run: (entry) => new Promise((resolve) => open.set(entry.name, resolve)),
		onDone: (result) => done.push(result.gate.name),
	});
	const end = async (name: string, status = 0) => {
		const resolve = open.get(name)!;
		open.delete(name);
		resolve({ gate: gates.find((entry) => entry.name === name)!, status, output: '', seconds: 0 });
		await vi.waitFor(() => expect(done).toContain(name));
	};
	return { results, done, end, running: () => [...open.keys()] };
}

describe('runGates', () => {
	it('starts gates in list order, up to the limit, and the next one when one ends', async () => {
		const run = start(
			['a', 'b', 'c'].map((name) => gate(name)),
			{
				concurrency: 2,
				memoryMb: 100_000,
			}
		);
		expect(run.running()).toEqual(['a', 'b']);
		await run.end('b');
		await vi.waitFor(() => expect(run.running()).toEqual(['a', 'c']));
		await run.end('a');
		await run.end('c');
		await run.results;
	});

	it('holds a gate back until its memory is free, and lets a smaller one go first', async () => {
		const run = start([gate('big', 4_000), gate('large', 3_000), gate('small', 500)], {
			concurrency: 4,
			memoryMb: 5_000,
		});
		expect(run.running()).toEqual(['big', 'small']);
		await run.end('small');
		expect(run.running()).toEqual(['big']);
		await run.end('big');
		await vi.waitFor(() => expect(run.running()).toEqual(['large']));
		await run.end('large');
		await run.results;
	});

	it('runs a gate that could never fit on its own', async () => {
		const run = start([gate('huge', 9_000), gate('small', 100)], {
			concurrency: 4,
			memoryMb: 2_000,
		});
		expect(run.running()).toEqual(['huge']);
		await run.end('huge');
		await vi.waitFor(() => expect(run.running()).toEqual(['small']));
		await run.end('small');
		await run.results;
	});

	it('runs every gate after one fails and reports them in list order', async () => {
		const run = start([gate('a'), gate('b')], { concurrency: 1, memoryMb: 100_000 });
		await run.end('a', 3);
		await vi.waitFor(() => expect(run.running()).toEqual(['b']));
		await run.end('b');
		expect((await run.results).map(({ gate: { name }, status }) => [name, status])).toEqual([
			['a', 3],
			['b', 0],
		]);
	});
});

describe('spawnGate', () => {
	const shell = (script: string): RootGate => ({ ...gate('x'), command: ['bash', '-c', script] });

	it('keeps the exit status and both output streams', async () => {
		const result = await spawnGate(tmpdir(), shell('echo out; echo err >&2; exit 4'));
		expect(result.status).toBe(4);
		expect(result.output).toContain('out');
		expect(result.output).toContain('err');
	});

	it('fails a gate that was killed or could not start, and says so', async () => {
		const killed = await spawnGate(tmpdir(), shell('kill -KILL $$'));
		expect(killed).toMatchObject({ status: 1, output: 'killed by SIGKILL\n' });
		const missing = await spawnGate(tmpdir(), { ...gate('x'), command: ['no-such-command'] });
		expect(missing.status).toBe(1);
		expect(missing.output).toContain('could not start');
	});
});
