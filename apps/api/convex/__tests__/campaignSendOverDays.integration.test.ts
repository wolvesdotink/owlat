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
import type { Doc, Id } from '../_generated/dataModel';
import { hashFraction } from '../campaigns/sendVariantSplit';
import { createTestContact } from './factories';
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

/** Of a day-1 IP, campaigns get 50, 100, 160, 160 and 560 on the days from today on. */
const AUDIENCE = 700;
const SLICES = [50, 100, 160, 160, 230];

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

/** Contacts of the audience, by their position in the index the walk follows. */
async function patchContacts(
	t: TestRunner,
	patch: (position: number) => Partial<Doc<'contacts'>> | undefined
): Promise<void> {
	await t.run(async (ctx) => {
		const contacts = await ctx.db.query('contacts').collect();
		for (const [position, contact] of contacts.entries()) {
			const fields = patch(position);
			if (fields) await ctx.db.patch(contact._id, fields);
		}
	});
}

/** Index positions of everyone queued so far, one entry per send row. */
async function queuedPositions(t: TestRunner): Promise<number[]> {
	return await t.run(async (ctx) =>
		(await ctx.db.query('emailSends').collect())
			.map((send) => Number(/^person-(\d+)@/.exec(send.contactEmail)?.[1]))
			.sort((a, b) => a - b)
	);
}

/** Hop until the day is spent (the walk parks) or the walk is over. */
async function walkDay(t: TestRunner, campaignId: Id<'campaigns'>): Promise<void> {
	for (;;) {
		await hop(t, campaignId);
		const job = (await readJob(t))!;
		if (job.phase === 'done' || job.resumeAt !== undefined) return;
	}
}

const readJob = (t: TestRunner) => t.run((ctx) => ctx.db.query('campaignSendJobs').first());

/** The day's plan line of a job, as a page commit takes it. */
function planDayOf(job: Doc<'campaignSendJobs'>) {
	return {
		planDayKey: job.planDayKey!,
		planDayIndex: job.planDayIndex!,
		planTotalDays: job.planTotalDays!,
		isPlanTruncated: job.isPlanTruncated!,
	};
}

async function nextDay(
	t: TestRunner,
	campaignId: Id<'campaigns'>,
	dayIndex: number
): Promise<void> {
	await deliverAllBut(t, campaignId, 0);
	await syncBeforeMidnight(t, dayIndex);
	vi.setSystemTime(MIDNIGHT + dayIndex * DAY_MS);
}

const range = (from: number, to: number) =>
	Array.from({ length: to - from }, (_, offset) => from + offset);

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

	it('counts all of the mail that is still waiting, however much it is', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		await t.run(async (ctx) => {
			const row = (await ctx.db.query('warmingState').first())!;
			await ctx.db.patch(row._id, {
				ips: [{ ...row.ips[0]!, currentDay: 14, dailyCap: 6_250, sentToday: 0 }],
			});
			const contact = (await ctx.db.query('contacts').first())!;
			for (let i = 0; i < 4_800; i += 1) {
				await ctx.db.insert('emailSends', {
					campaignId,
					contactId: contact._id,
					contactEmail: 'waiting@example.com',
					status: 'queued',
					queuedAt: Date.now(),
				});
			}
		});

		expect((await hop(t, campaignId)).pageEnqueued).toBe(200);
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

describe('the most engaged contacts of a multi-day send go first', () => {
	it('mails the engaged end of the audience on the first days, and everyone exactly once', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		// The index order is the wrong way round: the best contacts are its last.
		await patchContacts(t, (position) => ({
			engagementScore: position >= 650 ? 90 : position >= 550 ? 60 : position >= 390 ? 30 : 0,
		}));

		await walkDay(t, campaignId);
		expect(await queuedPositions(t)).toEqual(range(650, 700));
		await nextDay(t, campaignId, 1);
		await walkDay(t, campaignId);
		expect(await queuedPositions(t)).toEqual(range(550, 700));
		await nextDay(t, campaignId, 2);
		await walkDay(t, campaignId);
		expect(await queuedPositions(t)).toEqual(range(390, 700));

		for (const dayIndex of [3, 4]) {
			await nextDay(t, campaignId, dayIndex);
			await walkDay(t, campaignId);
		}
		expect(await queuedPositions(t)).toEqual(range(0, AUDIENCE));
	});

	it('mails everyone once while scores move, contacts join and leave, and a page is committed late', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		await patchContacts(t, (position) => ({ engagementScore: position < 60 ? 90 : 0 }));

		// Sixty are highly engaged and fifty fit today, so the walk stays on its page.
		const before = (await readJob(t))!;
		await hop(t, campaignId);
		expect(await readJob(t)).toMatchObject({ cursor: before.cursor, engagementPass: 'high' });
		// A second hop that read the same page finds its commit refused.
		const late = await t.mutation(internal.campaigns.walkerCommit.commitCampaignPage, {
			campaignId,
			read: {
				startedAt: before.startedAt,
				cursor: before.cursor,
				engagementPass: 'high',
				enqueuedCount: before.enqueuedCount,
				// Its own number, so that the count is what refuses it.
				hopNumber: (await readJob(t))!.hopNumber,
			},
			buckets: [],
			page: { nextCursor: null, pageCandidates: 0 },
			planDay: { ...planDayOf((await readJob(t))!), enqueuedToday: 0 },
		});
		expect(late.kind).toBe('stale');
		expect(await readJob(t)).toMatchObject({ phase: 'resolving', enqueuedToday: 50 });

		// Every score turns around: the mailed ones stay high, the unread end of the
		// index rises above the pass, the ten still waiting on the page fall below it.
		const mailed = new Set(await queuedPositions(t));
		const waiting = new Set(range(0, 60).filter((position) => !mailed.has(position)));
		await patchContacts(t, (position) =>
			mailed.has(position)
				? undefined
				: position === 699
					? { unsubscribedAt: Date.now() }
					: { engagementScore: position >= 600 ? 95 : 5 }
		);
		const joined = await t.run(async (ctx) => {
			const topicId = (await ctx.db.query('topics').first())!._id;
			const contactId = await ctx.db.insert(
				'contacts',
				createTestContact({ email: 'person-700@subscriber.example.com', doiStatus: 'confirmed' })
			);
			await ctx.db.insert('contactTopics', { contactId, topicId, addedAt: Date.now() });
			return contactId;
		});

		for (const dayIndex of [1, 2, 3, 4, 5]) {
			await nextDay(t, campaignId, dayIndex);
			await walkDay(t, campaignId);
			// The risen ones follow on day two.
			if (dayIndex === 1) {
				const positions = await queuedPositions(t);
				expect(positions).toEqual(expect.arrayContaining(range(600, 699)));
				expect(positions.filter((position) => waiting.has(position)).length).toBeLessThan(10);
			}
		}

		expect((await readJob(t))?.phase).toBe('done');
		expect(await queuedPositions(t)).toEqual([...range(0, 699), 700]);
		const rows = await t.run((ctx) => ctx.db.query('emailSends').collect());
		expect(rows.filter((row) => row.contactId === joined)).toHaveLength(1);
	});

	it('puts a new subscriber who just confirmed ahead of the cold end of the list', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		// Nobody has a score. The last contacts confirmed today; the import before
		// them vouched for consent given elsewhere.
		await patchContacts(t, (position) =>
			position >= 680
				? { doiStatus: 'confirmed', doiConfirmedAt: MIDNIGHT }
				: position >= 600
					? { doiStatus: 'confirmed', doiConfirmedAt: MIDNIGHT, doiAttestedSource: 'mailchimp' }
					: undefined
		);

		await walkDay(t, campaignId);

		expect(await queuedPositions(t)).toEqual([...range(0, 30), ...range(680, 700)]);
	});

	it('ends visibly when the audience is lost before the last pass', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		await patchContacts(t, (position) => ({ engagementScore: position < 60 ? 90 : 0 }));
		await hop(t, campaignId);
		await t.run(async (ctx) => await ctx.db.delete((await ctx.db.query('topics').first())!._id));
		await nextDay(t, campaignId, 1);

		await hop(t, campaignId);

		expect(await readJob(t)).toMatchObject({
			phase: 'done',
			engagementPass: 'high',
			enqueuedCount: 50,
			audienceLostAt: Date.now(),
		});
	});

	it('gives the A/B winner to the rest of the audience, and to nobody of the test group', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await startAcceptedSend(t);
		const testFraction = 0.4;
		// Nobody of the test group has a row here, so only the hash keeps them out.
		await t.run(async (ctx) => {
			const job = (await ctx.db.query('campaignSendJobs').first())!;
			await ctx.db.patch(job._id, { variantMode: 'ab_winner', testFraction, winningVariant: 'A' });
		});
		await patchContacts(t, (position) => ({ engagementScore: position >= 350 ? 90 : 0 }));
		const remainder = await t.run(async (ctx) =>
			(await ctx.db.query('contacts').collect()).flatMap((contact, position) =>
				hashFraction(campaignId, contact._id) >= testFraction ? [position] : []
			)
		);

		await walkDay(t, campaignId);
		expect((await queuedPositions(t)).every((position) => position >= 350)).toBe(true);
		for (const dayIndex of [1, 2, 3, 4]) {
			await nextDay(t, campaignId, dayIndex);
			await walkDay(t, campaignId);
		}

		expect((await readJob(t))?.phase).toBe('done');
		expect(await queuedPositions(t)).toEqual(remainder);
	});
});
