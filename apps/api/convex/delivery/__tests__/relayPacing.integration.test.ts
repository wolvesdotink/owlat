/**
 * A relay account's own limits: the rate per second, the 24 hour quota and the
 * part of both that campaigns leave free, read from the provider or entered by
 * an operator.
 */
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { api, internal } from '../../_generated/api';
import type { Doc } from '../../_generated/dataModel';
import schema from '../../schema';
import { modules } from '../../__tests__/testModules';
import {
	resolveLastMileRoutePlanFromDb,
	resolveSendRouteFromDb,
} from '../../lib/sendProviders/route';
import { hasPermission } from '../../lib/sessionOrganization';

const readAccountLimits = vi.hoisted(() => vi.fn());
vi.mock('../../lib/sendProviders', () => ({ providerFor: () => ({ readAccountLimits }) }));
vi.mock('../../lib/sessionOrganization', async () => ({
	...(await vi.importActual('../../lib/sessionOrganization')),
	requireOrgMember: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
	requireOrgPermission: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
	getMutationContext: vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'owner' }),
	hasPermission: vi.fn().mockReturnValue(true),
}));

const NOW = Date.UTC(2026, 10, 12, 9, 30);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	vi.stubEnv('EMAIL_PROVIDER', 'ses');
	vi.stubEnv('AWS_SES_REGION', 'us-east-1');
	vi.stubEnv('AWS_SES_ACCESS_KEY_ID', 'AKIA_TEST');
	vi.stubEnv('AWS_SES_SECRET_ACCESS_KEY', 'secret-test');
	readAccountLimits.mockReset();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function setup() {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	const take = (stream: 'campaign' | 'transactional', providerType = 'ses') =>
		t.mutation(internal.delivery.relayPacing.takeSlot, { providerType, stream });
	const limits = (row: Partial<Doc<'relayLimits'>>) =>
		t.run((ctx) =>
			ctx.db.insert('relayLimits', { providerType: 'ses', lastReadAt: Date.now(), ...row })
		);
	const sent = (counts: Doc<'providerHealth'>['sentByHour'], providerType = 'ses') =>
		t.run((ctx) =>
			ctx.db.insert('providerHealth', {
				providerType,
				status: 'healthy',
				recentSuccesses: 1,
				recentFailures: 0,
				successRate: 1,
				avgLatencyMs: 1,
				lastCheckedAt: NOW,
				consecutiveFailures: 0,
				sentByHour: counts,
			})
		);
	/** What the routing query tells the worker about a message on this relay. */
	const isHeld = async (messageType: 'campaign' | 'transactional', providerType = 'ses') => {
		const plan = await t.run((ctx) =>
			resolveLastMileRoutePlanFromDb(ctx, messageType, {
				to: 'a@example.com',
				from: 'b@example.com',
			})
		);
		return plan.usedUpRelays?.includes(providerType);
	};
	return { t, take, limits, sent, isHeld };
}

const THIS_HOUR = Math.floor(NOW / HOUR);
const entered = (limits: { maxPerSecond?: number; maxPer24Hours?: number }) => ({
	operator: { ...limits, updatedAt: NOW, updatedBy: 'admin-1' },
});

describe('a slot at a relay', () => {
	it('is free at once for an account without known limits', async () => {
		const { take, limits } = setup();
		await limits({});
		for (let i = 0; i < 5; i++) expect(await take('campaign')).toEqual({ kind: 'go', waitMs: 0 });
	});

	it('comes one after the other at the rate of the account', async () => {
		const { take, limits } = setup();
		await limits(entered({ maxPerSecond: 10 }));
		const waits = [];
		for (let i = 0; i < 4; i++) waits.push(await take('transactional'));
		expect(waits).toEqual([0, 100, 200, 300].map((waitMs) => ({ kind: 'go', waitMs })));
	});

	it('leaves a tenth of the rate to other mail, however much a campaign sends', async () => {
		const { take, limits } = setup();
		await limits(entered({ maxPerSecond: 10 }));
		// A campaign that always has mail ready: 9 slots a second for ten seconds.
		let last = 0;
		for (let i = 0; i <= 90; i++) {
			const slot = await take('campaign');
			if (slot.kind !== 'go') throw new Error('held');
			last = Date.now() + slot.waitMs;
			vi.setSystemTime(last);
		}
		expect(last - NOW).toBeGreaterThanOrEqual(10_000);
		expect(await take('transactional')).toEqual({ kind: 'go', waitMs: expect.any(Number) });
		const slot = await take('transactional');
		expect(slot.kind === 'go' && slot.waitMs).toBeLessThanOrEqual(200);
	});

	it('is refused when the wait would keep a worker for more than half a minute', async () => {
		const { take, limits } = setup();
		await limits(entered({ maxPerSecond: 1 }));
		const slots = [];
		for (let i = 0; i < 32; i++) slots.push(await take('transactional'));
		expect(slots[30]).toEqual({ kind: 'go', waitMs: 30_000 });
		expect(slots[31]).toMatchObject({ kind: 'hold' });
	});
});

describe('a held send', () => {
	it('costs a campaign no slot of its own when other mail fills the relay', async () => {
		const { take, limits } = setup();
		await limits(entered({ maxPerSecond: 1 }));
		for (let i = 0; i < 31; i++) await take('transactional');
		for (let i = 0; i < 10; i++) expect(await take('campaign')).toMatchObject({ kind: 'hold' });
		vi.setSystemTime(NOW + 32_000);
		expect(await take('campaign')).toEqual({ kind: 'go', waitMs: 0 });
	});

	it('does not wait out slots reserved at a rate that no longer applies', async () => {
		const { t, take, limits } = setup();
		await limits(entered({ maxPerSecond: 50 }));
		for (let i = 0; i < 200; i++) await take('campaign');
		await t.mutation(api.delivery.relayLimitSettings.update, {
			providerType: 'ses',
			maxPerSecond: 1,
			maxPer24Hours: null,
		});
		expect(await take('transactional')).toEqual({ kind: 'go', waitMs: 0 });
	});
});

describe('the 24 hour quota', () => {
	it.each([
		{ count: 899, isCampaignHeld: false },
		{ count: 900, isCampaignHeld: true },
	])('at $count of 1,000 holds a campaign: $isCampaignHeld', async ({ count, isCampaignHeld }) => {
		const { limits, sent, isHeld } = setup();
		await limits(entered({ maxPer24Hours: 1_000 }));
		await sent([{ hour: THIS_HOUR, count }]);
		expect(await isHeld('campaign')).toBe(isCampaignHeld);
		expect(await isHeld('transactional')).toBe(false);
	});

	it('counts what this deployment sent, and forgets it after a day', async () => {
		const { t, limits, isHeld } = setup();
		await limits(entered({ maxPer24Hours: 2 }));
		const record = () =>
			t.mutation(internal.lib.sendProviders.health.recordSendResult, {
				providerType: 'ses',
				success: true,
				latencyMs: 1,
			});
		await record();
		await record();
		expect(await isHeld('campaign')).toBe(true);
		vi.setSystemTime(NOW + 25 * HOUR);
		expect(await isHeld('campaign')).toBe(false);
	});

	it.each([
		{ by: 'this deployment', here: 950, elsewhere: 0 },
		{ by: 'another sender', here: 0, elsewhere: 950 },
	])('used up by $by moves only campaigns to the next relay', async ({ here, elsewhere }) => {
		vi.stubEnv('RESEND_API_KEY', 're_test');
		const { t, limits, sent } = setup();
		await limits({ account: { maxPer24Hours: 1_000, sentElsewhere: elsewhere, readAt: NOW } });
		// No health row before the first send of this deployment.
		if (here > 0) await sent([{ hour: THIS_HOUR, count: here }]);
		const routes = await t.run(async (ctx) => {
			for (const messageType of ['campaign', 'transactional'] as const) {
				await ctx.db.insert('providerRoutes', {
					messageType,
					strategy: 'priority_failover',
					providers: [
						{ providerType: 'ses', isEnabled: true },
						{ providerType: 'resend', isEnabled: true },
					],
					createdAt: NOW,
					updatedAt: NOW,
				});
			}
			return {
				campaign: (await resolveSendRouteFromDb(ctx, 'campaign'))?.providerType,
				transactional: (await resolveSendRouteFromDb(ctx, 'transactional'))?.providerType,
			};
		});
		expect(routes).toEqual({ campaign: 'resend', transactional: 'ses' });
	});
});

describe('the limits an account reports', () => {
	const row = async (t: ReturnType<typeof setup>['t']) =>
		(await t.run((ctx) => ctx.db.query('relayLimits').collect()))[0];
	const settle = (t: ReturnType<typeof setup>['t']) =>
		t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));

	it('are read once, count what others sent, and are read again after ten minutes', async () => {
		readAccountLimits.mockResolvedValue({
			maxPerSecond: 14,
			maxPer24Hours: 50_000,
			sentLast24Hours: 44_990,
		});
		const { t, take, sent, isHeld } = setup();
		await sent([{ hour: THIS_HOUR, count: 90 }]);
		expect(await take('campaign')).toEqual({ kind: 'go', waitMs: 0 });
		await take('campaign');
		await settle(t);
		expect(readAccountLimits).toHaveBeenCalledTimes(1);
		expect((await row(t))?.account).toMatchObject({ maxPerSecond: 14, sentElsewhere: 44_900 });
		expect(await isHeld('campaign')).toBe(false);

		readAccountLimits.mockResolvedValue({ maxPer24Hours: 50_000, sentLast24Hours: 45_000 });
		vi.setSystemTime(NOW + 11 * MINUTE);
		await take('campaign');
		await settle(t);
		expect(readAccountLimits).toHaveBeenCalledTimes(2);
		expect(await isHeld('campaign')).toBe(true);

		// With only held campaigns left, their hold has the account read again.
		readAccountLimits.mockResolvedValue({ maxPer24Hours: 50_000, sentLast24Hours: 100 });
		vi.setSystemTime(NOW + 22 * MINUTE);
		await t.mutation(internal.delivery.relayPacing.refreshAccount, { providerType: 'ses' });
		await settle(t);
		expect(await isHeld('campaign')).toBe(false);
	});

	it('are left out when the provider refuses, and asked for again after an hour', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		readAccountLimits.mockRejectedValue(new Error('AccessDenied'));
		const { t, take } = setup();
		await take('campaign');
		await settle(t);
		vi.setSystemTime(NOW + 30 * MINUTE);
		expect(await take('campaign')).toEqual({ kind: 'go', waitMs: 0 });
		await settle(t);
		expect(readAccountLimits).toHaveBeenCalledTimes(1);
		vi.setSystemTime(NOW + 61 * MINUTE);
		await take('campaign');
		await settle(t);
		expect(readAccountLimits).toHaveBeenCalledTimes(2);
	});

	it('are not asked of a provider that reports none', async () => {
		const { t, take } = setup();
		expect(await take('campaign', 'smtp')).toEqual({ kind: 'go', waitMs: 0 });
		await settle(t);
		expect(await row(t)).toBeUndefined();
	});

	it('are lowered by what an operator enters, and stop counting after a day', async () => {
		const { t, take, limits, isHeld } = setup();
		const account = { maxPerSecond: 100, maxPer24Hours: 10, sentElsewhere: 10, readAt: NOW };
		await limits({ account, ...entered({ maxPerSecond: 1 }) });
		const card = async () => (await t.query(api.delivery.relayLimitSettings.list, {})).relays[0];
		expect(await card()).toMatchObject({ readAt: NOW, isLowered: true });
		expect(await isHeld('campaign')).toBe(true);
		await take('transactional');
		expect(await take('transactional')).toEqual({ kind: 'go', waitMs: 1_000 });
		vi.setSystemTime(NOW + 25 * HOUR);
		expect(await isHeld('campaign')).toBe(false);
		// The card then says that the limits have to be read, not that there are none.
		expect(await card()).toMatchObject({
			readAt: null,
			isLowered: false,
			maxPerSecond: 1,
			maxPer24Hours: null,
		});
	});
});

describe('the limits setting', () => {
	const save = (limits: { maxPerSecond: number | null; maxPer24Hours: number | null }) => ({
		providerType: 'ses',
		...limits,
	});

	it('is saved, shown, and removed again', async () => {
		const { t } = setup();
		const update = api.delivery.relayLimitSettings.update;
		const relay = async () => (await t.query(api.delivery.relayLimitSettings.list, {})).relays[0];

		expect(await relay()).toMatchObject({ label: 'Amazon SES', maxPerSecond: null });
		await t.mutation(update, save({ maxPerSecond: 14, maxPer24Hours: 50_000 }));
		expect(await relay()).toMatchObject({
			maxPerSecond: 14,
			maxPer24Hours: 50_000,
			entered: { maxPerSecond: 14, maxPer24Hours: 50_000 },
		});
		const [entry] = await t.run((ctx) => ctx.db.query('auditLogs').collect());
		expect(entry).toMatchObject({ action: 'settings.relay_limits_updated', resourceId: 'ses' });
		await t.mutation(update, save({ maxPerSecond: null, maxPer24Hours: null }));
		expect(await relay()).toMatchObject({ maxPerSecond: null, maxPer24Hours: null });
	});

	it.each([
		{ maxPerSecond: 0, maxPer24Hours: null },
		{ maxPerSecond: 1.5, maxPer24Hours: null },
		{ maxPerSecond: null, maxPer24Hours: -1 },
		{ maxPerSecond: 1_001, maxPer24Hours: null },
		{ maxPerSecond: null, maxPer24Hours: 100_000_001 },
	])('refuses $maxPerSecond per second and $maxPer24Hours per day', async (limits) => {
		const { t } = setup();
		await expect(t.mutation(api.delivery.relayLimitSettings.update, save(limits))).rejects.toThrow(
			'whole number'
		);
	});

	it('refuses a provider that is not in use', async () => {
		const { t } = setup();
		const limits = { maxPerSecond: 1, maxPer24Hours: null };
		await expect(
			t.mutation(api.delivery.relayLimitSettings.update, { providerType: 'mandrill', ...limits })
		).rejects.toThrow('not in use');
	});

	it('is closed to members who may not change settings', async () => {
		vi.mocked(hasPermission).mockReturnValueOnce(false);
		const { t } = setup();
		await expect(
			t.mutation(
				api.delivery.relayLimitSettings.update,
				save({ maxPerSecond: 1, maxPer24Hours: null })
			)
		).rejects.toThrow('Only owners and admins');
	});
});
