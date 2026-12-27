/**
 * `bun run --cwd apps/web test:e2e [playwright arguments]`: the Playwright
 * suite against this checkout's own Convex backend.
 *
 *   bun run dev:stack up --backend-only    # a blank backend with this checkout's functions
 *   bun run --cwd apps/web test:e2e
 *   bun run dev:stack down --volumes
 *
 * Hands the suite the backend's URLs and instance secret, and ends it with a
 * clear message when the backend stops while it runs (suiteGuard.ts).
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webEnv } from '../../../scripts/dev-stack/config';
import { signalGroup } from '../../../scripts/dev-stack/supervise';
import {
	START_BACKEND,
	backendContainer,
	checkoutStack,
	describeBackend,
	inspectBackend,
	stackSecrets,
} from './backend';
import { killTree } from './processTree';
import { guardSuite } from './suiteGuard';

/** How long Playwright gets to write its report after it was asked to stop. */
const STOP_GRACE_MS = 60_000;
/**
 * The same after a SIGTERM. A CI runner that gives up on a step sends SIGKILL
 * 2.5 s after it, and what the suite started would outlive this script.
 */
const TERMINATE_GRACE_MS = 2_000;

const stack = checkoutStack();
const secrets = stackSecrets(stack);
const container = secrets && backendContainer(stack);
if (!secrets || !container) {
	console.error(`::error::This checkout has no Convex backend. Start one with: ${START_BACKEND}`);
	process.exit(1);
}
const before = inspectBackend(container);
if (!before?.running) {
	console.error(`::error::The Convex backend is not running: ${describeBackend(before)}.`);
	process.exit(1);
}

const web = fileURLToPath(new URL('..', import.meta.url));
// In a process group of its own, so that a stop reaches Playwright's workers too.
const suite = spawn(
	join(stack.config.root, 'node_modules', '.bin', 'playwright'),
	['test', '--config=e2e/playwright.config.ts', ...process.argv.slice(2)],
	{
		cwd: web,
		env: { ...process.env, ...webEnv(stack.config), E2E_INSTANCE_SECRET: secrets.instanceSecret },
		stdio: 'inherit',
		detached: true,
	}
);
let killTimer: ReturnType<typeof setTimeout> | undefined;
const killAfter = (graceMs: number) => {
	if (killTimer) clearTimeout(killTimer);
	killTimer = setTimeout(() => {
		if (suite.pid !== undefined) killTree(suite.pid);
	}, graceMs);
};
const stopSuite = () => {
	// Once only: on a second SIGINT Playwright quits without stopping the app
	// server and the browser. Every stop arms the timer, so it says whether one
	// is under way.
	if (killTimer) return;
	if (suite.pid !== undefined) signalGroup(suite.pid, 'SIGINT');
	killAfter(STOP_GRACE_MS);
};
const terminateSuite = () => {
	// Still SIGINT for Playwright, because SIGTERM ends it without that cleanup.
	stopSuite();
	killAfter(TERMINATE_GRACE_MS);
};
process.on('SIGINT', stopSuite);
process.on('SIGTERM', terminateSuite);
process.on('SIGHUP', terminateSuite);

let suiteRunning = true;
const suiteExit = new Promise<number>((resolve, reject) => {
	suite.once('error', (error) => {
		suiteRunning = false;
		reject(error);
	});
	suite.once('exit', (code) => {
		suiteRunning = false;
		resolve(code ?? 1);
	});
});
// Ends when the container stops, however it stops, or is not there any more.
const wait = spawn('docker', ['wait', container], { stdio: 'ignore' });

try {
	process.exitCode = await guardSuite({
		suite: suiteExit,
		stopSuite,
		backendStopped: new Promise((resolve) => {
			wait.once('error', () => resolve());
			wait.once('exit', () => resolve());
		}),
		inspect: () => inspectBackend(container),
		log: (line) => console.error(line),
	});
} finally {
	if (suiteRunning) {
		// Docker itself stopped answering: don't leave Playwright running alone.
		stopSuite();
		await suiteExit;
	}
	if (killTimer) clearTimeout(killTimer);
	wait.kill();
	process.off('SIGINT', stopSuite);
	process.off('SIGTERM', terminateSuite);
	process.off('SIGHUP', terminateSuite);
}
