// @vitest-environment node
/**
 * What a failed E2E run says about its backend: how the container ended, told
 * apart by what Docker recorded, and a log without the run's credentials.
 */
import { describe, expect, it } from 'vitest';
import { describeBackend, notableLines, parseBackendState, redactLog } from '../backend';

/** `docker inspect --format '{{json .State}}'`, reduced to what is read. */
function dockerState(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		Status: 'running',
		Running: true,
		OOMKilled: false,
		ExitCode: 0,
		StartedAt: '2026-01-01T00:00:00Z',
		FinishedAt: '0001-01-01T00:00:00Z',
		Health: { Status: 'healthy', FailingStreak: 0 },
		...overrides,
	});
}

describe('describeBackend', () => {
	it.each([
		[{}, 'running, health check: healthy'],
		[{ Health: undefined }, 'running'],
		[
			{ OOMKilled: true, Health: { Status: 'unhealthy' } },
			'running, health check: unhealthy, and one of its processes was killed for memory',
		],
		[
			{ Running: false, ExitCode: 137, OOMKilled: true },
			'killed because memory ran out (exit code 137)',
		],
		[{ Running: false, ExitCode: 137 }, 'killed with SIGKILL (exit code 137)'],
		[{ Running: false, ExitCode: 1 }, 'stopped with exit code 1'],
	])('reads %j as "%s"', (overrides, expected) => {
		expect(describeBackend(parseBackendState(dockerState(overrides)))).toBe(expected);
	});

	it('names a container that is gone', () => {
		expect(describeBackend(undefined)).toBe('its container was removed');
	});

	it('refuses an answer that is not a container state', () => {
		expect(() => parseBackendState('null')).toThrow(/container state/);
	});
});

describe('redactLog', () => {
	it('replaces every credential, the longer one of two that overlap first, and any JWT', () => {
		const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJkdW1teS11c2VyIn0.ZHVtbXktc2lnbmF0dXJl';
		const log = ['key convex-self-hosted|0123abcd', 'bare 0123abcd', `token ${jwt}`, 'ready'];

		expect(
			redactLog(log.join('\n'), [
				{ label: 'adminKey', value: '0123abcd' },
				{ label: 'adminKey', value: 'convex-self-hosted|0123abcd' },
				{ label: 'unset', value: '' },
			])
		).toBe(['key [adminKey]', 'bare [adminKey]', 'token [JWT]', 'ready'].join('\n'));
	});

	it('finds a credential that a colour code runs through', () => {
		expect(redactLog('key 0123\u001B[0mabcd', [{ label: 'key', value: '0123abcd' }])).toBe(
			'key [key]'
		);
	});
});

describe('notableLines', () => {
	it('drops the request log, so the end shows what happened to the backend', () => {
		const at = '2026-01-01T00:00:00.000000Z';
		const log = [
			`${at}  WARN first`,
			`${at} ERROR second`,
			`${at}  INFO convex-cloud-http: "GET /version HTTP/1.1" 200`,
			'Node executor says INFO here',
			'',
		].join('\n');

		expect(notableLines(log, 2)).toEqual([`${at} ERROR second`, 'Node executor says INFO here']);
	});
});
