// @vitest-environment node
/**
 * A backend that dies ends the suite at once, with a message that names it as
 * the cause, and never with a green result.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BackendState } from '../backend';
import { guardSuite } from '../suiteGuard';

const RUNNING: BackendState = {
	running: true,
	exitCode: 0,
	oomKilled: false,
	health: 'healthy',
	startedAt: '2026-01-01T00:00:00Z',
	finishedAt: '0001-01-01T00:00:00Z',
};
const KILLED: BackendState = { ...RUNNING, running: false, exitCode: 137, oomKilled: true };

function start() {
	const suite = Promise.withResolvers<number>();
	const backend = Promise.withResolvers<void>();
	const lines: string[] = [];
	const inspect = vi.fn((): BackendState | undefined => RUNNING);
	const stopSuite = vi.fn();
	const result = guardSuite({
		suite: suite.promise,
		backendStopped: backend.promise,
		stopSuite,
		inspect,
		log: (line) => lines.push(line),
	});
	return { suite, backend, lines, inspect, stopSuite, result };
}

describe('guardSuite', () => {
	it.each([0, 1])('passes on exit code %i of a suite whose backend is alive', async (code) => {
		const run = start();
		run.suite.resolve(code);

		await expect(run.result).resolves.toBe(code);
		expect(run.stopSuite).not.toHaveBeenCalled();
		expect(run.lines).toEqual([]);
	});

	it('stops the suite when the backend dies, and ends the output with the cause', async () => {
		const run = start();
		run.inspect.mockReturnValue(KILLED);
		run.stopSuite.mockImplementation(() => run.suite.resolve(130));
		run.backend.resolve();

		await expect(run.result).resolves.toBe(130);
		expect(run.stopSuite).toHaveBeenCalledOnce();
		expect(run.lines[0]).toContain('The Convex backend is gone: killed because memory ran out');
		expect(run.lines.at(-1)).toMatch(/^::error title=The Convex backend died.*exit code 137/);
	});

	it('fails a green suite whose backend died at the very end', async () => {
		const run = start();
		run.inspect.mockReturnValue(KILLED);
		run.suite.resolve(0);

		await expect(run.result).resolves.toBe(1);
		expect(run.lines).toHaveLength(1);
		expect(run.lines[0]).toMatch(/^::error /);
	});

	it('treats a removed container as a dead backend', async () => {
		const run = start();
		run.inspect.mockReturnValue(undefined);
		run.stopSuite.mockImplementation(() => run.suite.resolve(130));
		run.backend.resolve();

		await expect(run.result).resolves.toBe(130);
		expect(run.stopSuite).toHaveBeenCalledOnce();
		expect(run.lines.at(-1)).toMatch(/^::error .*its container was removed/);
	});

	it('goes on when only `docker wait` ended and the backend still runs', async () => {
		const run = start();
		run.backend.resolve();
		// The guard asks Docker before it decides; only then does the suite end.
		await vi.waitFor(() => expect(run.inspect).toHaveBeenCalled());
		run.suite.resolve(0);

		await expect(run.result).resolves.toBe(0);
		expect(run.stopSuite).not.toHaveBeenCalled();
		expect(run.lines).toEqual([]);
	});
});
