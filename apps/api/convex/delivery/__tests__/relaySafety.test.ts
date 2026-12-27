/** Whether stopped mail can slip out through the fallback while the mail server is away. */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import { FALLBACK_AFTER_OUTAGE_MS, recordRelaySafetyReport } from '../relaySafety';
import { modules } from './helpers/convexModules';

const NOW = Date.UTC(2026, 10, 1, 12);
const MINUTE = 60_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

function harness() {
	const t = convexTest(schema, modules);
	return {
		t,
		report: (observedAt: number, isRelayAllowed?: boolean) =>
			t.run((ctx) => recordRelaySafetyReport(ctx, { observedAt, isRelayAllowed })),
		stop: (at: number) => t.mutation(internal.delivery.relaySafety.recordStop, { at }),
		mayRelay: (waitedMs = FALLBACK_AFTER_OUTAGE_MS) =>
			t.query(internal.delivery.relaySafety.mayRelayDuringOutage, {
				waitingSince: Date.now() - waitedMs,
			}),
	};
}

describe('relaying during an outage of the mail server', () => {
	it('needs an explicit "allowed" from before the outage', async () => {
		const { report, mayRelay } = harness();
		expect(await mayRelay()).toBe(false);
		await report(NOW - 60 * MINUTE, true);
		expect(await mayRelay()).toBe(true);
	});

	it('is over the moment the server raises the alarm, whatever an older report said', async () => {
		const { report, stop, mayRelay } = harness();
		await report(NOW - 20 * MINUTE, true);
		await stop(NOW - 10 * MINUTE);
		expect(await mayRelay()).toBe(false);
		// A sync that read the server before the alarm and commits after it.
		await report(NOW - 11 * MINUTE, true);
		expect(await mayRelay()).toBe(false);
		await report(NOW - 5 * MINUTE, true);
		expect(await mayRelay()).toBe(true);
	});

	it('does not let an alarm delivered late undo a newer report', async () => {
		const { report, stop, mayRelay } = harness();
		await report(NOW - 5 * MINUTE, true);
		await stop(NOW - 10 * MINUTE);
		expect(await mayRelay()).toBe(true);
	});

	it('takes back an "allowed" but keeps a stop when the server no longer says', async () => {
		const { t, report, mayRelay } = harness();
		await report(NOW - 30 * MINUTE, true);
		await report(NOW - 20 * MINUTE);
		expect(await mayRelay()).toBe(false);

		await report(NOW - 15 * MINUTE, false);
		await report(NOW - 10 * MINUTE);
		const row = await t.run((ctx) =>
			ctx.db
				.query('instanceCounters')
				.withIndex('by_key', (q) => q.eq('key', 'relaySafety'))
				.first()
		);
		expect(row?.relaySafety).toEqual({ isRelayAllowed: false, observedAt: NOW - 15 * MINUTE });
	});

	it('waits out a restart, and does not wait again in an outage already known to be long', async () => {
		const { t, report, mayRelay } = harness();
		await report(NOW - 60 * MINUTE, true);
		expect(await mayRelay(FALLBACK_AFTER_OUTAGE_MS - 1)).toBe(false);

		const poll = (snapshot: { status: 'unreachable' | 'ok'; observedAt: number }) =>
			t.mutation(internal.delivery.mtaHealth.record, { snapshot });
		await poll({ status: 'unreachable', observedAt: NOW - 9 * MINUTE });
		expect(await mayRelay(0)).toBe(false);
		vi.setSystemTime(NOW + MINUTE);
		expect(await mayRelay(0)).toBe(true);
		// The polls themselves have stopped, so the outage may be long over.
		vi.setSystemTime(NOW + 60 * MINUTE);
		expect(await mayRelay(0)).toBe(false);
	});
});
