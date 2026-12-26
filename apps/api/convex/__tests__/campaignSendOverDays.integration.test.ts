/**
 * A campaign accepted as a multi-day send, followed from the schedule mutation
 * through every day of its walk: each cap window sends that day's slice, the
 * day-of-N state keeps counting from the first day, and mail still waiting from
 * earlier days takes its share of today's cap before new mail is added.
 */

import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE_WARMING_SCHEDULE } from '@owlat/shared/warming';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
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

// The walk schedules its enqueues and its next hop; each hop is driven by hand.
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(MIDNIGHT);
});

afterEach(() => {
	vi.clearAllTimers();
});

const MINUTE_MS = 60_000;

/** A day-1 IP carries 50, 100, 200, 200 and 700 on the days from today on. */
const AUDIENCE = 700;
const SLICES = [50, 100, 200, 200, 150];

function capOnScheduleDay(day: number): number {
	return Math.max(
		...BASE_WARMING_SCHEDULE.flatMap((entry) => (entry.day <= day ? [entry.cap] : []))
	);
}

/** The last sync before midnight on `dayIndex`: the day before, with its cap spent. */
async function syncBeforeMidnight(t: TestRunner, dayIndex: number): Promise<void> {
	await t.run(async (ctx) => {
		const row = (await ctx.db.query('warmingState').first())!;
		const cap = capOnScheduleDay(dayIndex);
		await ctx.db.patch(row._id, {
			totalDailyCap: cap,
			totalSentToday: cap,
			ips: [{ ...row.ips[0]!, currentDay: dayIndex, dailyCap: cap, sentToday: cap }],
			syncedAt: MIDNIGHT + dayIndex * DAY_MS - 3 * MINUTE_MS,
		});
	});
}

/** Accept the plan and start the send, one minute after `MIDNIGHT`. */
async function startAcceptedSend(t: TestRunner): Promise<Id<'campaigns'>> {
	await seedWarmingState(t, { totalSentToday: 0 });
	return acceptAndStart(t);
}

async function acceptAndStart(t: TestRunner): Promise<Id<'campaigns'>> {
	const campaignId = await seedSendableCampaign(t, AUDIENCE);
	const scheduledAt = MIDNIGHT + MINUTE_MS;
	await t.mutation(api.campaigns.scheduling.schedule, {
		campaignId,
		scheduledAt,
		sendOverDays: true,
	});
	vi.setSystemTime(scheduledAt);
	await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
	return campaignId;
}

function hop(t: TestRunner, campaignId: Id<'campaigns'>) {
	return t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
}

/** Every message but the last `waiting` ones has left the building. */
async function deliverAllBut(
	t: TestRunner,
	campaignId: Id<'campaigns'>,
	waiting: number
): Promise<void> {
	await t.run(async (ctx) => {
		const queued = await ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_status', (q) =>
				q.eq('campaignId', campaignId).eq('status', 'queued')
			)
			.collect();
		for (const send of queued.slice(0, queued.length - waiting)) {
			await ctx.db.patch(send._id, { status: 'sent', sentAt: Date.now() });
		}
	});
}

describe('a campaign sent over several days', () => {
	it('sends a slice in every cap window and keeps counting from the first day', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);

		const sent: number[] = [];
		const lines: string[] = [];
		for (let dayIndex = 0; dayIndex < SLICES.length; dayIndex += 1) {
			if (dayIndex > 0) {
				await syncBeforeMidnight(t, dayIndex);
				vi.setSystemTime(MIDNIGHT + dayIndex * DAY_MS);
			}
			sent.push((await hop(t, campaignId)).pageEnqueued);
			const plan = await t.query(api.campaigns.sendPlanQueries.getCampaignSendPlan, {
				campaignId,
			});
			lines.push(plan ? `day ${plan.day} of ${plan.totalDays}` : 'done');
			// The hop that finds the day spent parks the walk until midnight.
			await hop(t, campaignId);
			await deliverAllBut(t, campaignId, 0);
		}

		expect(sent).toEqual(SLICES);
		expect(lines).toEqual(['day 1 of 5', 'day 2 of 5', 'day 3 of 5', 'day 4 of 5', 'done']);
	});

	it("leaves room in today's cap for mail still waiting from yesterday", async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		await hop(t, campaignId);
		await hop(t, campaignId);
		await deliverAllBut(t, campaignId, 40);

		await syncBeforeMidnight(t, 1);
		vi.setSystemTime(MIDNIGHT + DAY_MS);

		// 100 fit on day two and 40 of them are already waiting.
		expect((await hop(t, campaignId)).pageEnqueued).toBe(60);
	});

	it('shares the cap with another campaign sending over the same days', async () => {
		const t = convexTest(schema, modules);
		const first = await startAcceptedSend(t);
		await hop(t, first);
		await hop(t, first);
		// Handed to the MTA, not sent yet: the 50 of today are spoken for.
		await t.run(async (ctx) => {
			for (const send of await ctx.db.query('emailSends').collect()) {
				await ctx.db.patch(send._id, { firstAttemptAt: Date.now() });
			}
		});
		vi.setSystemTime(MIDNIGHT);
		const second = await acceptAndStart(t);
		expect((await hop(t, second)).pageEnqueued).toBe(0);

		await deliverAllBut(t, first, 0);
		await syncBeforeMidnight(t, 1);
		vi.setSystemTime(MIDNIGHT + DAY_MS);

		// Each takes half of day two, whichever hop runs first.
		expect((await hop(t, first)).pageEnqueued).toBe(50);
		expect((await hop(t, second)).pageEnqueued).toBe(50);
	});

	it('gives no share to a paused or cancelled campaign, and no room to mail past its deadline', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		await t.run(async (ctx) => {
			const { _id, _creationTime, ...job } = (await ctx.db.query('campaignSendJobs').first())!;
			const { _id: _c, _creationTime: _t, ...campaign } = (await ctx.db.get(campaignId))!;
			const cancelled = await ctx.db.insert('campaigns', { ...campaign, status: 'cancelled' });
			await ctx.db.insert('campaignSendJobs', { ...job, campaignId: cancelled });
			const paused = await ctx.db.insert('campaigns', campaign);
			await ctx.db.insert('campaignSendJobs', {
				...job,
				campaignId: paused,
				holdStartedAt: Date.now(),
			});
			const contact = (await ctx.db.query('contacts').first())!;
			await ctx.db.insert('emailSends', {
				campaignId: cancelled,
				contactId: contact._id,
				contactEmail: 'lost@example.com',
				status: 'queued',
				queuedAt: Date.now() - 5 * DAY_MS,
				firstAttemptAt: Date.now() - 5 * DAY_MS,
			});
		});

		expect((await hop(t, campaignId)).pageEnqueued).toBe(SLICES[0]);
	});

	it('reads the capacity of the day the hop started on, although midnight has passed', async () => {
		const t = convexTest(schema, modules);
		await startAcceptedSend(t);
		await syncBeforeMidnight(t, 1);
		const audience = (await t.run((ctx) => ctx.db.query('campaignSendJobs').first()))!.audience;
		vi.setSystemTime(MIDNIGHT + DAY_MS);

		const capacityToday = async (now: number) =>
			(
				await t.query(internal.campaigns.sendPlanQueries.getSendPlanCapacity, {
					audience,
					countAudienceSize: false,
					now,
				})
			).capacityByDay[0];

		expect(await capacityToday(MIDNIGHT + DAY_MS - 1)).toBe(0);
		expect(await capacityToday(MIDNIGHT + DAY_MS)).toBe(100);
	});

	it('is listed with its day while it runs, and only while it is not deleted', async () => {
		const t = convexTest(schema, modules);
		const list = () => t.query(api.campaigns.sendPlanQueries.listCampaignSendPlans, {});
		const campaignId = await startAcceptedSend(t);
		await hop(t, campaignId);
		// A walk that fits one day has no day to count.
		await t.run(async (ctx) => {
			const { _id, _creationTime, ...job } = (await ctx.db.query('campaignSendJobs').first())!;
			await ctx.db.insert('campaignSendJobs', { ...job, planTotalDays: 1 });
		});

		expect(await list()).toEqual([expect.objectContaining({ campaignId, day: 1, totalDays: 5 })]);

		await t.run((ctx) => ctx.db.patch(campaignId, { deletedAt: Date.now() }));
		expect(await list()).toEqual([]);
	});
});
