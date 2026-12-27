/**
 * A campaign that goes through relays alone: each day queues what the relays'
 * accounts allow on it, and the warm-up of an MTA that carries no campaigns has
 * no say in it.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { relayDayCapacity } from '../campaigns/dayCapacity';
import {
	configureSesEnv,
	DAY_MS,
	MIDNIGHT,
	seedCampaignRoute,
	seedSendableCampaign,
	seedVerifiedRelayIdentity,
	seedWarmingState,
	useMtaPreflightEnv,
	type TestRunner,
} from './preflightFixtures';

const readAccountLimits = vi.hoisted(() => vi.fn());
vi.mock('../lib/sendProviders', async (importActual) => ({
	...(await importActual<object>()),
	providerFor: () => ({ readAccountLimits }),
}));
vi.mock('../lib/sessionOrganization', async () => {
	const { sessionOrganizationMock, MOCK_SINGLETON_ORG } = await import('./sessionOrganizationMock');
	return {
		...(await sessionOrganizationMock()),
		getSingletonOrganizationId: vi.fn().mockResolvedValue(MOCK_SINGLETON_ORG),
	};
});

const allModules = import.meta.glob('../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('posthog') &&
			!path.includes('delivery/worker.ts') &&
			!path.includes('campaigns/testSend') &&
			!path.includes('delivery/workpool')
	)
);

useMtaPreflightEnv();

const HOUR_MS = 60 * 60_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(MIDNIGHT);
	configureSesEnv();
	vi.stubEnv('RESEND_API_KEY', 're_test');
	readAccountLimits.mockReset();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.unstubAllEnvs();
});

type Limits = NonNullable<Doc<'relayLimits'>['operator']>;

const operator = (limits: Pick<Limits, 'maxPerSecond' | 'maxPer24Hours'>): Limits => ({
	...limits,
	updatedAt: MIDNIGHT,
	updatedBy: 'admin-1',
});

async function setUp(relays: Record<string, Partial<Doc<'relayLimits'>> | null>) {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	// The MTA carries other mail and is on the first day of its warm-up.
	await seedWarmingState(t, { totalSentToday: 0 });
	await seedCampaignRoute(t, {
		providers: Object.keys(relays).map((providerType) => ({ providerType, isEnabled: true })),
	});
	await t.run(async (ctx) => {
		for (const [providerType, row] of Object.entries(relays)) {
			if (row) await ctx.db.insert('relayLimits', { providerType, ...row });
		}
	});
	return t;
}

async function start(t: TestRunner, audience: number): Promise<Id<'campaigns'>> {
	const campaignId = await seedSendableCampaign(t, audience);
	await t.mutation(api.campaigns.scheduling.schedule, {
		campaignId,
		scheduledAt: Date.now() + 60_000,
	});
	vi.setSystemTime(Date.now() + 60_000);
	await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
	return campaignId;
}

const hop = (t: TestRunner, campaignId: Id<'campaigns'>) =>
	t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });

const readJob = async (t: TestRunner) =>
	(await t.run((ctx) => ctx.db.query('campaignSendJobs').first()))!;

/** The relay takes everything that waits, and counts it. */
async function relayAccepts(t: TestRunner, providerType: string): Promise<void> {
	await t.run(async (ctx) => {
		const queued = await ctx.db
			.query('emailSends')
			.withIndex('by_status', (q) => q.eq('status', 'queued'))
			.collect();
		for (const send of queued) await ctx.db.patch(send._id, { status: 'sent' });
		const row = await ctx.db
			.query('providerHealth')
			.withIndex('by_provider_type', (q) => q.eq('providerType', providerType))
			.first();
		const sentByHour = [
			...(row?.sentByHour ?? []),
			{ hour: Math.floor(Date.now() / HOUR_MS), count: queued.length },
		];
		if (row) await ctx.db.patch(row._id, { sentByHour });
		else await ctx.db.insert('providerHealth', healthRow({ providerType, sentByHour }));
	});
}

const healthRow = (fields: Partial<Doc<'providerHealth'>>) => ({
	providerType: 'resend',
	status: 'healthy' as const,
	recentSuccesses: 1,
	recentFailures: 0,
	successRate: 1,
	avgLatencyMs: 1,
	lastCheckedAt: MIDNIGHT,
	consecutiveFailures: 0,
	...fields,
});

/** Hop until the day is spent or the walk is over; what the day queued. */
async function walkDay(t: TestRunner, campaignId: Id<'campaigns'>): Promise<number> {
	let queued = 0;
	for (;;) {
		queued += (await hop(t, campaignId)).pageEnqueued;
		const job = await readJob(t);
		if (job.phase === 'done' || job.resumeAt !== undefined) return queued;
	}
}

describe('a campaign larger than the daily quota of its relay', () => {
	it('queues each day what the quota leaves for campaigns, and nothing waits for days', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 100 }) } });
		const campaignId = await start(t, 500);

		const days: number[] = [];
		for (let day = 0; (await readJob(t)).phase !== 'done'; day += 1) {
			vi.setSystemTime(MIDNIGHT + day * DAY_MS + 60_000);
			days.push(await walkDay(t, campaignId));
			await relayAccepts(t, 'resend');
		}

		// Six days, longer than a message may wait, and never more than 90 of 100.
		expect(days).toEqual([90, 90, 90, 90, 90, 50]);
		expect(days.length * DAY_MS).toBeGreaterThan(GOVERNED_MTA_MAX_MESSAGE_AGE_MS);
	});

	it('charges a message the relay has taken since the last hop only once', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 1_000 }) } });
		const campaignId = await start(t, 1_100);

		expect((await hop(t, campaignId)).pageEnqueued).toBe(500);
		await relayAccepts(t, 'resend');
		expect((await hop(t, campaignId)).pageEnqueued).toBe(400);
		expect((await hop(t, campaignId)).pageEnqueued).toBe(0);
		expect((await readJob(t)).resumeAt).toBe(MIDNIGHT + DAY_MS);
	});

	it('makes room during the day for other mail that uses the account', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 1_000 }) } });
		const campaignId = await start(t, 1_100);
		await hop(t, campaignId);
		await relayAccepts(t, 'resend');
		await t.run(async (ctx) => {
			const row = (await ctx.db.query('providerHealth').first())!;
			const [bucket] = row.sentByHour!;
			await ctx.db.patch(row._id, { sentByHour: [{ ...bucket!, count: 800 }] });
		});

		expect((await hop(t, campaignId)).pageEnqueued).toBe(100);
	});

	it('keeps to a limit that somebody enters during the day', async () => {
		const t = await setUp({ resend: null });
		const campaignId = await start(t, 1_100);
		expect((await hop(t, campaignId)).pageEnqueued).toBe(500);
		await relayAccepts(t, 'resend');
		await t.run((ctx) =>
			ctx.db.insert('relayLimits', {
				providerType: 'resend',
				operator: operator({ maxPer24Hours: 1_000 }),
			})
		);

		expect((await hop(t, campaignId)).pageEnqueued).toBe(400);
		expect((await hop(t, campaignId)).pageEnqueued).toBe(0);
	});

	it('keeps to a limit that is lowered while the mail still waits', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 2_000 }) } });
		const campaignId = await start(t, 1_900);
		expect((await hop(t, campaignId)).pageEnqueued).toBe(500);
		await t.run(async (ctx) => {
			const row = (await ctx.db.query('relayLimits').first())!;
			await ctx.db.patch(row._id, { operator: operator({ maxPer24Hours: 600 }) });
		});

		// A day is 540 now, and 500 of it are waiting already.
		expect(await walkDay(t, campaignId)).toBe(40);
	});

	it('does not take the progress of another campaign off its own share of the day', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 2_000 }) } });
		const slow = await start(t, 1_000);
		// A second campaign halves the day, and has queued its 900 before this one goes on.
		await t.run(async (ctx) => {
			const { _id, _creationTime, ...campaign } = (await ctx.db.get(slow))!;
			const campaignId = await ctx.db.insert('campaigns', campaign);
			const job = (await ctx.db.query('campaignSendJobs').first())!;
			const { _id: _job, _creationTime: _created, ...fields } = job;
			await ctx.db.insert('campaignSendJobs', { ...fields, campaignId });
		});
		expect((await hop(t, slow)).pageEnqueued).toBe(500);
		await relayAccepts(t, 'resend');
		await t.run(async (ctx) => {
			const row = (await ctx.db.query('providerHealth').first())!;
			const [bucket] = row.sentByHour!;
			await ctx.db.patch(row._id, { sentByHour: [{ ...bucket!, count: 500 + 900 }] });
		});

		expect((await hop(t, slow)).pageEnqueued).toBe(400);
	});

	it('counts the audience once there is room, when others have used up the first day', async () => {
		const t = await setUp({ ses: null });
		readAccountLimits.mockResolvedValueOnce({ maxPer24Hours: 100, sentLast24Hours: 500 });
		const campaignId = await start(t, 200);
		expect(await walkDay(t, campaignId)).toBe(0);

		vi.setSystemTime(MIDNIGHT + DAY_MS + 60_000);
		readAccountLimits.mockResolvedValueOnce({ maxPer24Hours: 100, sentLast24Hours: 0 });
		expect(await walkDay(t, campaignId)).toBe(90);
		expect(await readJob(t)).toMatchObject({ plannedTotal: 200, isPlannedTotalLowerBound: false });
	});

	it('takes the most engaged contacts first', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 100 }) } });
		const campaignId = await start(t, 200);
		await hop(t, campaignId);
		expect((await readJob(t)).engagementPass).toBeDefined();
	});

	it('reads the limits of an account nobody has asked yet before the first page', async () => {
		const t = await setUp({ ses: null });
		readAccountLimits.mockResolvedValue({ maxPer24Hours: 200, sentLast24Hours: 50 });
		const campaignId = await start(t, 400);

		// 180 for campaigns, and 50 went out from elsewhere.
		expect((await hop(t, campaignId)).pageEnqueued).toBe(130);
		await hop(t, campaignId);
		expect(readAccountLimits).toHaveBeenCalledTimes(1);
	});

	it('sends in one go through a relay without known limits', async () => {
		const t = await setUp({ resend: null });
		const campaignId = await start(t, 400);
		expect(await hop(t, campaignId)).toEqual({ done: true, pageEnqueued: 400 });
	});
});

describe('a campaign with a relay for what is over the warm-up', () => {
	/** The own MTA carries campaigns, 50 today, and SES takes the rest. */
	async function setUpOverflow(limits: Partial<Doc<'relayLimits'>> | null) {
		readAccountLimits.mockResolvedValue(null);
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		await seedWarmingState(t, { totalSentToday: 0 });
		await seedCampaignRoute(t, {
			providers: [
				{ providerType: 'mta', isEnabled: true },
				{ providerType: 'ses', isEnabled: true },
			],
			deliverabilityFallback: {
				isEnabled: true,
				relayProviderType: 'ses',
				isWarmupOverflowEnabled: true,
			},
		});
		if (limits) {
			await t.run((ctx) => ctx.db.insert('relayLimits', { providerType: 'ses', ...limits }));
		}
		return t;
	}

	const startVerified = async (t: TestRunner, audience: number) => {
		const campaignId = await start(t, audience);
		await seedVerifiedRelayIdentity(t, 'verified.example.com');
		return campaignId;
	};

	const FROM = { fromEmail: 'sender@verified.example.com' };

	it('sends in one go while no limit of the relay is known', async () => {
		const t = await setUpOverflow(null);
		const campaignId = await startVerified(t, 300);

		expect(await walkDay(t, campaignId)).toBe(300);
		expect((await readJob(t)).phase).toBe('done');
		expect(await t.query(api.campaigns.sendingReadiness.getSendingReadiness, FROM)).toEqual({
			capped: false,
			reason: 'fallback_limits_unknown',
			ownToday: 50,
			fallback: { label: 'Amazon SES', state: 'ready' },
		});
		expect(
			await t.query(api.analytics.reputationQueries.getCampaignSendEstimate, {
				recipientCount: 300,
				...FROM,
			})
		).toMatchObject({ estimatedDays: 1 });
	});

	it('queues each day what the warm-up and the relay carry together', async () => {
		const t = await setUpOverflow({ operator: operator({ maxPer24Hours: 100 }) });
		const campaignId = await startVerified(t, 300);

		// The warm-up carries 50 and then 100, the relay 90 of its 100 on each day.
		expect(await t.query(api.campaigns.sendingReadiness.getSendingReadiness, FROM)).toEqual({
			capped: true,
			today: 140,
			growsTo: 190,
			growsAt: MIDNIGHT + DAY_MS,
			fallback: { label: 'Amazon SES', state: 'ready' },
			split: { ownToday: 50, relayToday: 90 },
		});
		expect(
			await t.query(api.analytics.reputationQueries.getCampaignSendEstimate, {
				recipientCount: 300,
				...FROM,
			})
		).toMatchObject({ estimatedDays: 2, remainingToday: 140 });
		expect(await walkDay(t, campaignId)).toBe(140);
		expect((await readJob(t)).resumeAt).toBe(MIDNIGHT + DAY_MS);
	});

	it('asks for the limits of the relay before the first page', async () => {
		const t = await setUpOverflow(null);
		readAccountLimits.mockResolvedValueOnce({ maxPer24Hours: 100, sentLast24Hours: 0 });
		const campaignId = await startVerified(t, 300);

		expect(await walkDay(t, campaignId)).toBe(140);
	});

	it('charges a message only once on the last day of the warm-up', async () => {
		const t = await setUpOverflow({ operator: operator({ maxPer24Hours: 1_000 }) });
		await t.run(async (ctx) => {
			const row = (await ctx.db.query('warmingState').first())!;
			await ctx.db.patch(row._id, { ips: [{ ...row.ips[0]!, currentDay: 29, dailyCap: 600 }] });
		});
		const campaignId = await startVerified(t, 1_500);

		// Campaigns get 480 of the 600, and 900 of what the relay takes.
		expect((await hop(t, campaignId)).pageEnqueued).toBe(500);
		await relayAccepts(t, 'ses');
		expect(await walkDay(t, campaignId)).toBe(880);
	});

	it('keeps to the warm-up while the sender is not verified for the relay', async () => {
		const t = await setUpOverflow(null);
		const campaignId = await start(t, 300);

		expect(await walkDay(t, campaignId)).toBe(50);
	});
});

describe('relayDayCapacity', () => {
	const limits = (row: Partial<Doc<'relayLimits'>>) =>
		({ providerType: 'resend', ...row }) as Doc<'relayLimits'>;
	const health = (sentByHour: Doc<'providerHealth'>['sentByHour']) =>
		healthRow({ sentByHour }) as Doc<'providerHealth'>;
	const hourOf = (at: number) => Math.floor(at / HOUR_MS);

	it('charges today with the mail since midnight, not with the last 24 hours', () => {
		const sent = health([
			{ hour: hourOf(MIDNIGHT) - 1, count: 900 },
			{ hour: hourOf(MIDNIGHT), count: 100 },
		]);
		expect(
			relayDayCapacity(
				{ limits: limits({ operator: operator({ maxPer24Hours: 1_000 }) }), health: sent },
				MIDNIGHT + 60_000
			)
		).toEqual([800, 900]);
	});

	it('is bounded by the rate in the time that is left', () => {
		expect(
			relayDayCapacity(
				{ limits: limits({ operator: operator({ maxPerSecond: 1 }) }), health: null },
				MIDNIGHT + 23 * HOUR_MS
			)
		).toEqual([3_240, 77_760]);
	});

	it('plans with a reading that is days old, but not with what others sent back then', () => {
		const account = { maxPer24Hours: 1_000, sentElsewhere: 500, readAt: MIDNIGHT - 3 * DAY_MS };
		expect(relayDayCapacity({ limits: limits({ account }), health: null }, MIDNIGHT)).toEqual([
			900, 900,
		]);
	});

	it('never falls below nothing, and is unknown without a limit', () => {
		const account = { maxPer24Hours: 100, sentElsewhere: 500, readAt: MIDNIGHT };
		expect(relayDayCapacity({ limits: limits({ account }), health: null }, MIDNIGHT)).toEqual([
			0, 0,
		]);
		expect(relayDayCapacity({ limits: limits({}), health: null }, MIDNIGHT)).toBeNull();
	});
});

describe('getSendingReadiness — campaigns through relays', () => {
	const readiness = (t: TestRunner) =>
		t.query(api.campaigns.sendingReadiness.getSendingReadiness, {});

	it('quotes what the account allows, not the warm-up of an MTA without campaigns', async () => {
		const t = await setUp({ resend: { operator: operator({ maxPer24Hours: 1_000 }) } });
		expect(await readiness(t)).toMatchObject({ capped: true, today: 900, relayPerDay: 900 });
		const estimate = await t.query(api.analytics.reputationQueries.getCampaignSendEstimate, {
			recipientCount: 5_000,
		});
		expect(estimate.estimatedDays).toBe(1);
	});

	it('adds up the relays of a failover, and says when one of them is unknown', async () => {
		const known = await setUp({
			resend: { operator: operator({ maxPer24Hours: 1_000 }) },
			ses: { operator: operator({ maxPer24Hours: 100 }) },
		});
		expect(await readiness(known)).toMatchObject({ today: 990, relayPerDay: 990 });

		const unknown = await setUp({
			resend: { operator: operator({ maxPer24Hours: 1_000 }) },
			ses: null,
		});
		expect(await readiness(unknown)).toMatchObject({
			capped: false,
			reason: 'relay_limits_unknown',
		});
	});

	it('leaves out a relay that is failing', async () => {
		const t = await setUp({
			resend: { operator: operator({ maxPer24Hours: 1_000 }) },
			ses: { operator: operator({ maxPer24Hours: 100 }) },
		});
		await t.run((ctx) =>
			ctx.db.insert(
				'providerHealth',
				healthRow({ providerType: 'resend', status: 'down', lastCheckedAt: Date.now() })
			)
		);
		expect(await readiness(t)).toMatchObject({ relayPerDay: 90 });
	});
});
