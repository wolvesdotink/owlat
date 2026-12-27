/**
 * After a failed E2E run: what became of the Convex backend, and its log.
 *
 *   bun e2e/save-backend-state.ts <report-dir>
 *
 * Prints the container's state and the end of its log, and writes both to
 * `<report-dir>/convex-backend/`, which the workflow uploads with the
 * Playwright report. The log goes through `redactLog` first: the job output and
 * the artifact are public. The scan before the upload
 * (scan-report-secrets.ts) checks the files again.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import {
	backendContainer,
	checkoutStack,
	describeBackend,
	inspectBackend,
	notableLines,
	redactLog,
	runCredentials,
} from './backend';

const PRINTED_LINES = 100;
const MAX_LOG_BYTES = 256 * 1024 * 1024;

const dir = process.argv[2];
if (!dir) {
	console.error('usage: save-backend-state.ts <report-dir>');
	process.exit(2);
}

const stack = checkoutStack();
const container = backendContainer(stack);
if (!container) {
	console.info('There is no Convex backend container, so no state or log to save.');
	process.exit(0);
}

const state = inspectBackend(container);
if (!state) {
	console.info(`Convex backend: ${describeBackend(state)}; there is no log to save.`);
	process.exit(0);
}
const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const summary = [
	`Convex backend: ${describeBackend(state)}`,
	`Out-of-memory kill: ${state.oomKilled ? 'yes' : 'no'}`,
	`Started: ${state.startedAt}`,
	...(state.running ? [] : [`Stopped: ${state.finishedAt}`]),
	`Memory of this machine now: ${gigabytes(freemem())} free of ${gigabytes(totalmem())}`,
].join('\n');

const logs = spawnSync('docker', ['logs', container], {
	encoding: 'utf8',
	maxBuffer: MAX_LOG_BYTES,
});
if (logs.error) throw logs.error;
const log = redactLog(`${logs.stdout}${logs.stderr}`, runCredentials(stack));

const out = join(dir, 'convex-backend');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'state.txt'), `${summary}\n`);
writeFileSync(join(out, 'log.txt'), log);

console.info(summary);
console.info(`::group::The backend's log without its INFO lines, last ${PRINTED_LINES}`);
console.info(notableLines(log, PRINTED_LINES).join('\n'));
console.info('::endgroup::');
