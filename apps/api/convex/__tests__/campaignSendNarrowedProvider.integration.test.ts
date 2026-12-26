/**
 * A campaign while the MTA is narrowed for a mailbox provider: the walk queues
 * for the provider what it takes that day, holds the rest of its contacts back,
 * and comes back for them until everyone has the mail, once.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import {
	DAY_MS,
	MIDNIGHT,
	seedSendableCampaign,
	seedWarmingState,
	useMtaPreflightEnv,
	type TestRunner,
} from './preflightFixtures';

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

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(MIDNIGHT);
});

afterEach(() => {
	vi.clearAllTimers();
});

const MINUTE_MS = 60_000;

/** What a new IP carries on the days from today on. */
const CAPS = [50, 100, 200, 200, 700, 700, 700, 700];

type Narrowed = NonNullable<Doc<'warmingState'>['ips'][number]['narrowedProviders']>;

async function patchIp(
	t: TestRunner,
	fields: Partial<Doc<'warmingState'>['ips'][number]>,
	syncedAt = Date.now()
): Promise<void> {
	await t.run(async (ctx) => {
		const row = (await ctx.db.query('warmingState').first())!;
		await ctx.db.patch(row._id, { ips: [{ ...row.ips[0]!, ...fields }], syncedAt });
	});
}

/** A running campaign whose first `atMicrosoft` contacts have an Outlook.com address. */
async function start(
	t: TestRunner,
	audience: number,
	atMicrosoft: number,
	narrowedProviders: Narrowed
): Promise<Id<'campaigns'>> {
	await seedWarmingState(t, { totalSentToday: 0 });
	await patchIp(t, { narrowedProviders });
	const campaignId = await seedSendableCampaign(t, audience);
	await t.run(async (ctx) => {
		const contacts = await ctx.db.query('contacts').take(atMicrosoft);
		for (const [index, contact] of contacts.entries()) {
			await ctx.db.patch(contact._id, { email: `person-${index}@outlook.com` });
		}
	});
	await t.mutation(api.campaigns.scheduling.schedule, {
		campaignId,
		scheduledAt: MIDNIGHT + MINUTE_MS,
		sendOverDays: true,
	});
	vi.setSystemTime(MIDNIGHT + MINUTE_MS);
	await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
	return campaignId;
}

const readJob = async (t: TestRunner) =>
	(await t.run((ctx) => ctx.db.query('campaignSendJobs').first()))!;

const readSends = (t: TestRunner) => t.run((ctx) => ctx.db.query('emailSends').collect());

const isAtMicrosoft = (send: Doc<'emailSends'>) => send.contactEmail.endsWith('@outlook.com');

/** Hop until the walk waits for the next day or is over; what the day queued. */
async function walkDay(t: TestRunner, campaignId: Id<'campaigns'>) {
	const before = new Set((await readSends(t)).map((send) => send._id));
	for (;;) {
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		const job = await readJob(t);
		if (job.phase === 'done' || job.resumeAt !== undefined) break;
	}
	const queued = (await readSends(t)).filter((send) => !before.has(send._id));
	const microsoft = queued.filter(isAtMicrosoft).length;
	return { microsoft, others: queued.length - microsoft };
}

/** Midnight of `day`, with the mail gone out except `waiting` messages to Microsoft. */
async function nextDay(t: TestRunner, day: number, waiting = 0): Promise<void> {
	await t.run(async (ctx) => {
		const queued = await ctx.db
			.query('emailSends')
			.withIndex('by_status', (q) => q.eq('status', 'queued'))
			.collect();
		const kept = new Set(queued.filter(isAtMicrosoft).slice(0, waiting));
		for (const send of queued) {
			if (!kept.has(send)) await ctx.db.patch(send._id, { status: 'sent', sentAt: Date.now() });
		}
	});
	vi.setSystemTime(MIDNIGHT + day * DAY_MS + MINUTE_MS);
	await patchIp(t, { currentDay: day + 1, dailyCap: CAPS[day]!, sentToday: 0 });
}

const HALF: Narrowed = [{ provider: 'microsoft', capMultiplier: 0.5 }];
const TENTH: Narrowed = [{ provider: 'microsoft', capMultiplier: 0.1 }];

describe('a campaign while a mailbox provider takes less mail', () => {
	it('queues what the provider takes each day, until everyone has the mail once', async () => {
		const t = convexTest(schema, modules);
		// Everyone fits in the first day, but not everyone at Microsoft.
		const campaignId = await start(t, 45, 40, TENTH);

		const days = [await walkDay(t, campaignId)];
		expect((await readJob(t)).resumeAt).toBe(MIDNIGHT + DAY_MS);
		for (let day = 1; (await readJob(t)).phase !== 'done'; day += 1) {
			await nextDay(t, day);
			days.push(await walkDay(t, campaignId));
		}

		// A tenth of the caps 50, 100, 200 and 200.
		expect(days).toEqual([
			{ microsoft: 5, others: 5 },
			{ microsoft: 10, others: 0 },
			{ microsoft: 20, others: 0 },
			{ microsoft: 5, others: 0 },
		]);
		const contacts = (await readSends(t)).map((send) => send.contactId);
		expect(contacts).toHaveLength(45);
		expect(new Set(contacts).size).toBe(45);
	});

	it('gives the rest of the day to contacts at other providers', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 300, 150, HALF);

		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 25, others: 25 });
		await nextDay(t, 1);
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 50, others: 50 });
	});

	it("takes mail that still waits for the provider off the provider's day", async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 300, 150, HALF);
		await walkDay(t, campaignId);

		// 100 is the day and 50 the part Microsoft takes. 20 of each are taken already.
		await nextDay(t, 1, 20);
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 30, others: 50 });
	});

	it('sends the rest when the provider takes everything again', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 45, 40, TENTH);
		await walkDay(t, campaignId);

		await nextDay(t, 1);
		await patchIp(t, { narrowedProviders: undefined });
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 35, others: 0 });
		expect((await readJob(t)).phase).toBe('done');
	});

	it('holds back from a walk that began before the provider was narrowed', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 600, 590, []);
		await patchIp(t, { currentDay: 5, dailyCap: 750 });
		// Campaigns get 600 of the 750, so everyone fits in the day and this is a
		// plain walk. Its first page takes 500.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		expect(await readSends(t)).toHaveLength(500);

		// The 500 still wait and are more than a tenth of the day.
		await patchIp(t, { narrowedProviders: TENTH });
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 0, others: 10 });
		await nextDay(t, 5);
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 70, others: 0 });
		await nextDay(t, 6);
		expect(await walkDay(t, campaignId)).toEqual({ microsoft: 20, others: 0 });

		expect((await readJob(t)).phase).toBe('done');
		const contacts = (await readSends(t)).map((send) => send.contactId);
		expect(contacts).toHaveLength(600);
		expect(new Set(contacts).size).toBe(600);
	});

	it('says that it takes at least another day while contacts are held back', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 45, 40, TENTH);
		await walkDay(t, campaignId);
		expect(
			await t.query(api.campaigns.sendPlanQueries.getCampaignSendPlan, { campaignId })
		).toMatchObject({ isMultiDay: true, day: 1, totalDays: 2, isHoldingBack: true });
	});

	it('says "at least" from the first day on when the audience takes several days anyway', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await start(t, 300, 150, TENTH);
		const plan = () => t.query(api.campaigns.sendPlanQueries.getCampaignSendPlan, { campaignId });

		await walkDay(t, campaignId);
		expect(await plan()).toMatchObject({ day: 1, isHoldingBack: true });

		await nextDay(t, 1);
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		expect(await plan()).toMatchObject({ day: 2, isHoldingBack: true });
	});

	it('names the provider and what part of a day it takes in the send estimate', async () => {
		const t = convexTest(schema, modules);
		await seedWarmingState(t, { totalSentToday: 0 });
		await patchIp(t, { narrowedProviders: HALF });
		const estimate = await t.query(api.analytics.reputationQueries.getCampaignSendEstimate, {
			recipientCount: 40,
		});
		expect(estimate).toMatchObject({
			estimatedDays: 1,
			slowProviders: [{ provider: 'microsoft', percentOfDay: 50 }],
		});
	});
});
