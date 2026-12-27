/**
 * A campaign on the own MTA with a fallback that takes what the warm-up has no
 * room for: a day queues what both take together, and the page, the estimate and
 * the mail-server pre-flight say the same.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import { assessCampaignMailServer } from '../campaigns/mailServerPreflight';
import { capacityOfDay, type PlanCapacity } from '../campaigns/planDay';
import { loadCampaignDayCapacity } from '../campaigns/dayCapacity';
import { writeInstanceCounter } from '../lib/instanceCounters';
import {
	configureSesEnv,
	DAY_MS,
	MIDNIGHT,
	seedCampaignRoute,
	seedSendableCampaign,
	seedVerifiedRelayIdentity,
	seedWarmingState,
	useMtaPreflightEnv,
	warmingIp,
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

const FROM = 'sender@verified.example.com';
const HOUR_MS = 60 * 60_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(MIDNIGHT);
	configureSesEnv();
	readAccountLimits.mockReset().mockResolvedValue(null);
});

afterEach(() => vi.clearAllTimers());

/** Day 1 of the warm-up (50 a day, then 100) and Amazon SES behind it. */
async function setUp(
	options: {
		perDay?: number;
		isDomainVerified?: boolean;
		isOverflowEnabled?: boolean;
		audience?: number;
	} = {}
): Promise<{ t: TestRunner; campaignId: Id<'campaigns'> }> {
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
			isWarmupOverflowEnabled: options.isOverflowEnabled ?? true,
		},
	});
	const campaignId = await seedSendableCampaign(t, options.audience ?? 1);
	if (options.isDomainVerified !== false) {
		await seedVerifiedRelayIdentity(t, 'verified.example.com');
	}
	if (options.perDay !== undefined) await limitRelay(t, options.perDay);
	return { t, campaignId };
}

async function limitRelay(t: TestRunner, maxPer24Hours: number): Promise<void> {
	await t.run(async (ctx) => {
		const operator = { maxPer24Hours, updatedAt: MIDNIGHT, updatedBy: 'admin-1' };
		const row = await ctx.db.query('relayLimits').first();
		if (row) await ctx.db.patch(row._id, { operator });
		else await ctx.db.insert('relayLimits', { providerType: 'ses', operator });
	});
}

async function start(t: TestRunner, campaignId: Id<'campaigns'>): Promise<void> {
	await t.mutation(api.campaigns.scheduling.schedule, {
		campaignId,
		scheduledAt: Date.now() + 60_000,
	});
	vi.setSystemTime(Date.now() + 60_000);
	await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
}

const hop = async (t: TestRunner, campaignId: Id<'campaigns'>) =>
	(await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId })).pageEnqueued;

const readJob = (t: TestRunner, campaignId: Id<'campaigns'>) =>
	t.run(
		async (ctx) =>
			(await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
				.first())!
	);

/** Hop until the day is spent or the walk is over; what the day queued. */
async function walkDay(t: TestRunner, campaignId: Id<'campaigns'>): Promise<number> {
	let queued = 0;
	for (;;) {
		queued += await hop(t, campaignId);
		const job = await readJob(t, campaignId);
		if (job.phase === 'done' || job.resumeAt !== undefined) return queued;
	}
}

/** Both take what waits: our server up to its cap, the fallback the rest. */
async function transportsAccept(t: TestRunner): Promise<{ own: number; relay: number }> {
	return await t.run(async (ctx) => {
		const queued = await ctx.db
			.query('emailSends')
			.withIndex('by_status', (q) => q.eq('status', 'queued'))
			.collect();
		for (const send of queued) await ctx.db.patch(send._id, { status: 'sent' });
		const warming = (await ctx.db.query('warmingState').first())!;
		const own = Math.min(queued.length, warming.totalDailyCap - warming.totalSentToday);
		await ctx.db.patch(warming._id, {
			totalSentToday: warming.totalSentToday + own,
			ips: warming.ips.map((ip) => ({ ...ip, sentToday: ip.sentToday + own })),
		});
		const relay = queued.length - own;
		const health = await ctx.db.query('providerHealth').first();
		const sentByHour = [
			...(health?.sentByHour ?? []),
			{ hour: Math.floor(Date.now() / HOUR_MS), count: relay },
		];
		if (health) await ctx.db.patch(health._id, { sentByHour });
		else {
			await ctx.db.insert('providerHealth', {
				providerType: 'ses',
				status: 'healthy',
				recentSuccesses: 1,
				recentFailures: 0,
				successRate: 1,
				avgLatencyMs: 1,
				lastCheckedAt: MIDNIGHT,
				consecutiveFailures: 0,
				sentByHour,
			});
		}
		return { own, relay };
	});
}

/** The own MTA's next warm-up day begins. */
async function warmUpTo(t: TestRunner, day: number, dailyCap: number): Promise<void> {
	await t.run(async (ctx) => {
		const warming = (await ctx.db.query('warmingState').first())!;
		await ctx.db.patch(warming._id, {
			totalDailyCap: dailyCap,
			totalSentToday: 0,
			ips: [warmingIp({ ip: '203.0.113.10', phase: 'ramp', currentDay: day, dailyCap })],
			syncedAt: Date.now(),
		});
	});
}

const capacityFor = (t: TestRunner, fromEmail?: string) =>
	t.run((ctx) => loadCampaignDayCapacity(ctx, { now: Date.now(), fromEmail }));

describe('what campaigns may send per day with a fallback', () => {
	it('adds what the fallback takes to every day of the warm-up', async () => {
		const { t } = await setUp({ perDay: 100 });
		const withFallback = (await capacityFor(t, FROM))!;
		const alone = (await capacityFor(t))!;

		expect(alone).toMatchObject({ limitedBy: 'warmup', remainingToday: 50 });
		expect(withFallback).toMatchObject({
			limitedBy: 'warmup_and_relay',
			remainingToday: 140,
			fullToday: 140,
			split: { ownToday: 50, relayToday: 90 },
		});
		// The last day of the warm-up included: the fallback has a rate for each of them.
		expect(withFallback.byDay).toEqual(alone.byDay.map((own) => own + 90));
		expect(withFallback.byDay.length).toBeGreaterThan(2);
	});

	it('knows no limit when the account of the fallback has none', async () => {
		const { t } = await setUp();
		expect(await capacityFor(t, FROM)).toBeNull();
	});

	it('leaves the fallback out when it may not take the rest of a day', async () => {
		const unverified = await setUp({ perDay: 100, isDomainVerified: false });
		expect(await capacityFor(unverified.t, FROM)).toMatchObject({ limitedBy: 'warmup' });
		const outagesOnly = await setUp({ perDay: 100, isOverflowEnabled: false });
		expect(await capacityFor(outagesOnly.t, FROM)).toMatchObject({ limitedBy: 'warmup' });
	});
});

describe('the send walk with a fallback', () => {
	it('fills each day with what both take, and charges no message twice', async () => {
		const { t, campaignId } = await setUp({ perDay: 100, audience: 400 });
		await start(t, campaignId);

		expect(await walkDay(t, campaignId)).toBe(140);
		expect(await transportsAccept(t)).toEqual({ own: 50, relay: 90 });
		// The room both have left is gone as well, and the day is still 140.
		expect(await hop(t, campaignId)).toBe(0);

		vi.setSystemTime(MIDNIGHT + DAY_MS + 60_000);
		await warmUpTo(t, 2, 100);
		expect(await walkDay(t, campaignId)).toBe(190);
		expect(await transportsAccept(t)).toEqual({ own: 100, relay: 90 });
	});

	it('goes on after a hop of which everything was accepted', async () => {
		const { t, campaignId } = await setUp({ perDay: 1_000, audience: 1_100 });
		await start(t, campaignId);

		expect(await hop(t, campaignId)).toBe(500);
		await transportsAccept(t);
		// 50 and 900 make the day; the 500 that left are charged once.
		expect(await hop(t, campaignId)).toBe(450);
	});

	it('keeps to a limit that is lowered while the mail still waits', async () => {
		const { t, campaignId } = await setUp({ perDay: 1_000, audience: 1_100 });
		await start(t, campaignId);
		expect(await hop(t, campaignId)).toBe(500);
		await limitRelay(t, 600);
		// 50 and 540 now, and 500 of it are waiting already.
		expect(await walkDay(t, campaignId)).toBe(90);
	});

	it('asks the account of the fallback for its limits before the first page', async () => {
		const { t, campaignId } = await setUp({ audience: 400 });
		readAccountLimits.mockResolvedValue({ maxPer24Hours: 100, sentLast24Hours: 0 });
		await start(t, campaignId);
		expect(await walkDay(t, campaignId)).toBe(140);
		expect(readAccountLimits).toHaveBeenCalledTimes(1);
	});

	it('gives a campaign that starts later its part of the day, and never more than is left', async () => {
		const { t, campaignId } = await setUp({ perDay: 1_000, audience: 1_100 });
		await start(t, campaignId);
		expect(await hop(t, campaignId)).toBe(500);
		await transportsAccept(t);
		const second = await t.run(async (ctx) => {
			const { _id, _creationTime, ...campaign } = (await ctx.db.get(campaignId))!;
			const copy = await ctx.db.insert('campaigns', campaign);
			const {
				_id: _job,
				_creationTime: _created,
				...job
			} = (await ctx.db.query('campaignSendJobs').first())!;
			await ctx.db.insert('campaignSendJobs', {
				...job,
				campaignId: copy,
				cursor: '',
				planDayKey: undefined,
				planDayCapacity: undefined,
				enqueuedToday: undefined,
				enqueuedCount: 0,
			});
			return copy;
		});

		// The first has had its half (475) of the 950 already.
		expect(await hop(t, campaignId)).toBe(0);
		// 450 are left, half of them for the second.
		expect(await hop(t, second)).toBe(225);
	});
});

describe('capacityOfDay with a warm-up that grows', () => {
	const job = (fields: Partial<Doc<'campaignSendJobs'>>) =>
		({ planDayKey: '2026-07-27', ...fields }) as Doc<'campaignSendJobs'>;
	const capacity = (fields: Partial<PlanCapacity>): PlanCapacity => ({
		capacityByDay: [40, 190],
		relayRoomToday: 40,
		fullToday: 140,
		plannedTotal: null,
		isPlannedTotalCounted: false,
		...fields,
	});

	it('takes today as today was, not as tomorrow will be', () => {
		expect(capacityOfDay(job({ enqueuedToday: 120 }), capacity({}), MIDNIGHT).byDay[0]).toBe(140);
	});

	it('never rises again after a limit has dropped', () => {
		const dropped = capacityOfDay(
			job({ planDayCapacity: 140, enqueuedToday: 50 }),
			capacity({ relayRoomToday: 10, fullToday: 60 }),
			MIDNIGHT
		);
		expect(dropped.planDayCapacity).toBe(60);
		expect(
			capacityOfDay(job({ planDayCapacity: 60, enqueuedToday: 50 }), capacity({}), MIDNIGHT)
				.planDayCapacity
		).toBe(60);
	});
});

describe('what the campaign page says', () => {
	const readiness = (t: TestRunner, fromEmail?: string) =>
		t.query(api.campaigns.sendingReadiness.getSendingReadiness, { fromEmail });
	const estimate = (t: TestRunner, fromEmail?: string) =>
		t.query(api.analytics.reputationQueries.getCampaignSendEstimate, {
			recipientCount: 300,
			fromEmail,
		});

	it('quotes the part of today that each of them takes', async () => {
		const { t } = await setUp({ perDay: 100 });
		expect(await readiness(t, FROM)).toEqual({
			capped: true,
			today: 140,
			growsTo: 190,
			growsAt: MIDNIGHT + DAY_MS,
			split: { ownToday: 50, relayToday: 90 },
			fallback: { state: 'ready', label: 'Amazon SES' },
		});
	});

	it('says that a fallback is set up but cannot take this mail yet', async () => {
		const { t } = await setUp({ perDay: 100, isDomainVerified: false });
		expect(await readiness(t, FROM)).toMatchObject({
			today: 50,
			fallback: { state: 'unready', label: 'Amazon SES' },
		});
		// Without a sender nobody can tell, so the domain is not held against it.
		expect((await readiness(t)).fallback.state).toBe('ready');
	});

	it('shortens the estimate for a sender the fallback may carry', async () => {
		const { t } = await setUp({ perDay: 100 });
		const alone = (await estimate(t)).estimatedDays;
		expect((await estimate(t, FROM)).estimatedDays).toBe(2);
		expect(alone).toBeGreaterThan(2);
	});
});

describe('the mail-server pre-flight with a fallback', () => {
	const assess = (t: TestRunner) =>
		t.run((ctx) => assessCampaignMailServer(ctx, { now: MIDNIGHT, fromEmail: FROM }));
	const health = (
		t: TestRunner,
		mtaHealth: Omit<
			NonNullable<Parameters<typeof writeInstanceCounter>[2]['mtaHealth']>,
			'observedAt'
		>
	) =>
		t.run((ctx) =>
			writeInstanceCounter(ctx, 'mtaHealth', { mtaHealth: { ...mtaHealth, observedAt: MIDNIGHT } })
		);
	const relaySafety = (t: TestRunner, isRelayAllowed: boolean) =>
		t.run((ctx) =>
			writeInstanceCounter(ctx, 'relaySafety', {
				relaySafety: { isRelayAllowed, observedAt: MIDNIGHT },
			})
		);

	it('lets a campaign go while every address is held', async () => {
		const held = { status: 'degraded' as const, isAllIpsBlocked: true };
		const { t } = await setUp();
		await health(t, held);
		expect(await assess(t)).toBeNull();

		const unverified = await setUp({ isDomainVerified: false });
		await health(unverified.t, held);
		expect(await assess(unverified.t)).toBe('allIpsHeld');
	});

	it('lets it go past an unreachable server only when that server last allowed it', async () => {
		const { t } = await setUp();
		await health(t, { status: 'unreachable' });
		expect(await assess(t)).toBe('unreachable');
		await relaySafety(t, false);
		expect(await assess(t)).toBe('unreachable');
		await relaySafety(t, true);
		expect(await assess(t)).toBeNull();
	});

	it('still refuses while port 25 is blocked', async () => {
		const { t } = await setUp();
		await relaySafety(t, true);
		await health(t, {
			status: 'degraded',
			smtpOutbound: {
				status: 'degraded',
				checkedAt: MIDNIGHT,
				ips: [{ ip: '192.0.2.10', status: 'failed', reason: 'connect ETIMEDOUT' }],
			},
		});
		expect(await assess(t)).toBe('port25Blocked');
	});
});
