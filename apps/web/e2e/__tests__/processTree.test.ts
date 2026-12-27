// @vitest-environment node
/** Stopping the suite by force reaches what Playwright started, and nothing else. */
import { describe, expect, it } from 'vitest';
import { descendantGroups } from '../processTree';

describe('descendantGroups', () => {
	const table = [
		'    1     0     1',
		'  100     1   100', // the suite runner's own group
		'  200   100   200', // Playwright
		'  201   200   200', // a worker, in Playwright's group
		'  300   200   300', // the app server's shell
		'  301   300   300', // the app server
		'  400   201   400', // a browser started by the worker
		'  500     1   500', // somebody else
		'',
	].join('\n');

	it('lists the groups of the process and of all its descendants, once each', () => {
		expect(descendantGroups(table, 200).sort()).toEqual([200, 300, 400]);
	});

	it('is empty for a process that has exited', () => {
		expect(descendantGroups(table, 999)).toEqual([]);
	});
});
