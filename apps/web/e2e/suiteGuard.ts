import { describeBackend, type BackendState } from './backend';

/** The suite's process and the backend's container, as the guard needs them. */
export interface GuardedRun {
	/** Resolves with Playwright's exit code. */
	readonly suite: Promise<number>;
	/** Asks Playwright to stop the way Ctrl-C does, so it still writes its report. */
	stopSuite(): void;
	/** Resolves when `docker wait` ends: the container stopped, or it lost track of it. */
	readonly backendStopped: Promise<void>;
	/** Undefined once the container has been removed. */
	inspect(): BackendState | undefined;
	log(line: string): void;
}

/**
 * Waits for the suite, and ends it as soon as the backend is gone.
 *
 * Without a backend every test that is left fails on its own selector or
 * timeout, and nothing in those failures names the cause. So the first thing
 * that happens is a line saying what became of the backend, and the last line
 * of the output says it again, after Playwright's summary. The result is never
 * 0 in that case, even if the tests that ran had passed.
 */
export async function guardSuite(run: GuardedRun): Promise<number> {
	const first = await Promise.race([
		run.suite.then(() => 'suite' as const),
		run.backendStopped.then(() => 'backend' as const),
	]);
	if (first === 'backend') {
		const state = run.inspect();
		if (!state?.running) {
			run.stopSuite();
			run.log(`\nThe Convex backend is gone: ${describeBackend(state)}. Stopping the suite.`);
		}
	}
	const code = await run.suite;
	const state = run.inspect();
	if (state?.running) return code;
	run.log(
		`::error title=The Convex backend died during the E2E suite::${describeBackend(state)}. ` +
			'Test failures after that moment are a consequence, not the cause.'
	);
	return code || 1;
}
