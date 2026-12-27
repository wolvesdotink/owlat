/**
 * What one hop of the campaign send walker (`resolveCampaignPage`) and the A/B
 * winner phase (`sendCampaignWinnerToRemainder`) leave behind: the send rows,
 * the scheduled enqueue chunks and their send instants, the job checkpoint, the
 * day's plan line, the daily send count, the next hop and the completion.
 *
 * Scheduled work is held on fake timers and read back from
 * `_scheduled_functions`; each hop is driven explicitly.
 */

import { convexTest, type TestConvex } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import {
	createTestCampaign,
	createTestCampaignSender,
	createTestContact,
	createTestDomain,
	createTestEmailTemplate,
	createTestSegment,
	createTestTopic,
} from './factories';
import { readInstanceCounter } from '../lib/instanceCounters';
import { resolveNextSendTime } from '../lib/emailHelpers';
import { testFractionForSplit } from '../campaigns/sendVariantSplit';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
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

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

type Harness = TestConvex<typeof schema>;

const ENQUEUE = 'delivery/enqueue:enqueueCampaignEmails';
const HOP = 'campaigns/send:resolveCampaignPage';
const FAIL = 'campaigns/walkerCommit:failUnsendableSends';

interface SeedOptions {
	recipients: number;
	timezones?: string[];
	campaign?: Record<string, unknown>;
	segment?: boolean;
}

async function seedSending(
	t: Harness,
	options: SeedOptions
): Promise<{
	campaignId: Id<'campaigns'>;
	templateId: Id<'emailTemplates'>;
	topicId: Id<'topics'>;
	domainId: Id<'domains'>;
}> {
	return await t.run(async (ctx) => {
		await ctx.db.insert('instanceSettings', { createdAt: Date.now() });
		const domainId = await ctx.db.insert(
			'domains',
			createTestDomain({ domain: 'example.com', status: 'verified', lastVerifiedAt: Date.now() })
		);
		await ctx.db.insert(
			'campaignSenders',
			createTestCampaignSender({ email: 'sender@example.com' })
		);
		const templateId = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				status: 'published',
				subject: 'Hello {{firstName}}',
				htmlContent: '<p>Body for {{firstName}}</p>',
				defaultLanguage: 'en',
			})
		);
		const topicId = await ctx.db.insert('topics', createTestTopic({ requireDoubleOptIn: false }));
		for (let i = 0; i < options.recipients; i++) {
			const contactId = await ctx.db.insert(
				'contacts',
				createTestContact({
					email: `w${i}@example.com`,
					firstName: `First${i}`,
					doiStatus: 'not_required',
					timezone: options.timezones?.[i % options.timezones.length] ?? 'UTC',
				})
			);
			await ctx.db.insert('contactTopics', { contactId, topicId, addedAt: Date.now() });
		}
		const audience = options.segment
			? {
					kind: 'segment' as const,
					segmentId: await ctx.db.insert('segments', createTestSegment()),
				}
			: { kind: 'topic' as const, topicId };
		const campaignId = await ctx.db.insert(
			'campaigns',
			createTestCampaign({
				status: 'sending',
				sentAt: Date.now(),
				emailTemplateId: templateId,
				fromEmail: 'sender@example.com',
				fromName: 'Test Sender',
				audience,
				subject: undefined,
				isABTest: false,
				...options.campaign,
			})
		);
		return { campaignId, templateId, topicId, domainId };
	});
}

interface Pending {
	id: string;
	name: string;
	scheduledTime: number;
	args: Record<string, unknown>;
}

async function pendingScheduled(t: Harness): Promise<Pending[]> {
	return await t.run(async (ctx) =>
		(await ctx.db.system.query('_scheduled_functions').collect())
			.filter((job) => job.state.kind === 'pending')
			.map((job) => ({
				id: String(job._id),
				name: job.name,
				scheduledTime: job.scheduledTime,
				args: job.args[0] as Record<string, unknown>,
			}))
	);
}

/** The scheduled functions a step added, by diffing the pending set around it. */
async function scheduledBy(t: Harness, step: () => Promise<unknown>): Promise<Pending[]> {
	const before = new Set((await pendingScheduled(t)).map((job) => job.id));
	await step();
	return (await pendingScheduled(t)).filter((job) => !before.has(job.id));
}

async function readState(t: Harness, campaignId: Id<'campaigns'>) {
	return await t.run(async (ctx) => ({
		campaign: await ctx.db.get(campaignId),
		job: await ctx.db
			.query('campaignSendJobs')
			.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
			.first(),
		sends: await ctx.db
			.query('emailSends')
			.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
			.collect(),
		daily: (await readInstanceCounter(ctx.db, 'sends')).dailySendCount,
	}));
}

function hop(t: Harness, campaignId: Id<'campaigns'>) {
	return t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
}

describe('resolveCampaignPage — what one page hop writes', () => {
	it('the last page: rows, one enqueue, the done checkpoint, the plan day and the daily count', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 3 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		let result: unknown;
		const scheduled = await scheduledBy(t, async () => {
			result = await hop(t, campaignId);
		});

		expect(result).toEqual({ done: true, pageEnqueued: 3 });
		const state = await readState(t, campaignId);
		expect(state.sends).toHaveLength(3);
		expect(state.sends.every((send) => send.status === 'queued')).toBe(true);
		expect(state.sends.map((send) => send.personalizedSubject).sort()).toEqual([
			'Hello First0',
			'Hello First1',
			'Hello First2',
		]);
		expect(scheduled.map((job) => job.name)).toEqual([ENQUEUE]);
		const enqueue = scheduled[0]!.args;
		expect(enqueue).toMatchObject({
			campaignId,
			from: 'Test Sender <sender@example.com>',
			subject: 'Hello {{firstName}}',
			htmlContent: '<p>Body for {{firstName}}</p>',
			audienceType: 'topic',
		});
		expect(enqueue).not.toHaveProperty('gmailPromotionMarkup');
		const emails = enqueue['emails'] as Array<{ emailSendId: string; email: string }>;
		expect(emails.map((email) => email.email).sort()).toEqual([
			'w0@example.com',
			'w1@example.com',
			'w2@example.com',
		]);
		expect(new Set(emails.map((email) => email.emailSendId))).toEqual(
			new Set(state.sends.map((send) => String(send._id)))
		);
		expect(state.job).toMatchObject({
			phase: 'done',
			enqueuedCount: 3,
			totalCandidates: 3,
			enqueuedToday: 3,
		});
		expect(state.job?.planDayKey).toBeTypeOf('string');
		expect(state.job?.resumeAt).toBeUndefined();
		expect(state.daily).toBe(3);
		// Not the empty-audience fast path: completion waits for the sends.
		expect(state.campaign?.status).toBe('sending');
	});

	it('carries the custom properties the email uses, and lets a built-in name win', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, templateId } = await seedSending(t, { recipients: 2 });
		await t.run(async (ctx) => {
			await ctx.db.patch(templateId, {
				subject: 'News for {{company}}',
				htmlContent: "<p>{{firstName}} of {{company|'your team'}}, {{unsubscribe_link}}</p>",
				plainTextContent: 'Plan: {{plan}}',
			});
			const contacts = await ctx.db.query('contacts').collect();
			for (const key of ['company', 'plan', 'city', 'firstName', 'unsubscribe_link']) {
				const propertyId = await ctx.db.insert('contactProperties', {
					key,
					label: key,
					type: 'string',
					createdAt: Date.now(),
				});
				await ctx.db.insert('contactPropertyValues', {
					contactId: contacts.find((contact) => contact.email === 'w0@example.com')!._id,
					propertyId,
					value: `${key} & Co`,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
			}
		});
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		const [enqueue] = await scheduledBy(t, () => hop(t, campaignId));

		const emails = enqueue!.args['emails'] as Array<{ email: string; properties?: unknown }>;
		expect(new Map(emails.map(({ email, properties }) => [email, properties]))).toEqual(
			new Map([
				[
					'w0@example.com',
					[
						{ key: 'company', value: 'company & Co' },
						{ key: 'plan', value: 'plan & Co' },
					],
				],
				['w1@example.com', undefined],
			])
		);
		const { sends } = await readState(t, campaignId);
		expect(sends.map((send) => send.personalizedSubject).sort()).toEqual([
			'News for ',
			'News for company & Co',
		]);
	});

	it('enqueues a page in chunks of fifty recipients', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 120 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		const chunks = scheduled.filter((job) => job.name === ENQUEUE);
		expect(chunks.map((job) => (job.args['emails'] as unknown[]).length).sort()).toEqual([
			20, 50, 50,
		]);
		expect(scheduled.filter((job) => job.name === HOP)).toHaveLength(0);
	});

	it('a page with more to come advances the cursor and schedules the next hop', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 520 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		let result: unknown;
		const scheduled = await scheduledBy(t, async () => {
			result = await hop(t, campaignId);
		});

		expect(result).toEqual({ done: false, pageEnqueued: 500 });
		expect(scheduled.filter((job) => job.name === HOP)).toHaveLength(1);
		const state = await readState(t, campaignId);
		expect(state.sends).toHaveLength(500);
		expect(state.job).toMatchObject({ phase: 'resolving', enqueuedCount: 500 });
		expect(state.job?.cursor).not.toBe('');
		expect(state.daily).toBe(500);
	});

	it('schedules a timezone-aware page per zone at its local send hour', async () => {
		const t = convexTest(schema, modules);
		const zones = ['America/New_York', 'Asia/Tokyo'];
		const { campaignId } = await seedSending(t, {
			recipients: 4,
			timezones: zones,
			campaign: { useRecipientTimezone: true, scheduledHour: 9, scheduledMinute: 30 },
		});
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		const now = Date.now();
		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		const chunks = scheduled.filter((job) => job.name === ENQUEUE);
		expect(chunks).toHaveLength(2);
		const byInstant = new Map(
			chunks.map((job) => [job.scheduledTime, (job.args['emails'] as unknown[]).length])
		);
		expect(byInstant).toEqual(
			new Map(zones.map((zone) => [resolveNextSendTime(zone, 9, 30, now), 2]))
		);
	});

	it('records recipients whose template is gone as failed, with the reason', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, templateId } = await seedSending(t, { recipients: 520 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		await hop(t, campaignId);
		await t.run(async (ctx) => ctx.db.patch(templateId, { deletedAt: Date.now() }));

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		const walked = await readState(t, campaignId);
		expect(walked.sends).toHaveLength(520);
		expect(scheduled.filter((job) => job.name === ENQUEUE)).toEqual([]);
		const [failing, ...others] = scheduled.filter((job) => job.name === FAIL);
		expect(others).toEqual([]);
		expect(failing?.args['emailSendIds']).toHaveLength(20);
		expect(walked.job).toMatchObject({ phase: 'done', enqueuedCount: 520, enqueuedToday: 500 });
		// Nothing was handed to delivery, so today's budget and count stay as they were.
		expect(walked.daily).toBe(500);

		// Ten rows a batch: the first one hands the rest to a second.
		const fail = (job: Pending | undefined) => () =>
			t.mutation(internal.campaigns.walkerCommit.failUnsendableSends, job?.args as never);
		const next = (await scheduledBy(t, fail(failing))).filter((job) => job.name === FAIL);
		expect(next.map((job) => (job.args['emailSendIds'] as unknown[]).length)).toEqual([10]);
		const last = (await scheduledBy(t, fail(next[0]))).filter((job) => job.name === FAIL);
		expect(last).toEqual([]);
		const failed = (await readState(t, campaignId)).sends.filter(
			(send) => send.status === 'failed'
		);
		expect(failed).toHaveLength(20);
		expect(new Set(failed.map((send) => send.errorCode))).toEqual(
			new Set(['TEMPLATE_UNAVAILABLE'])
		);
	});

	it('records recipients whose sending domain was removed as failed, and hands none to delivery', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, domainId } = await seedSending(t, { recipients: 520 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		await hop(t, campaignId);
		await t.run(async (ctx) => ctx.db.delete(domainId));

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		expect(scheduled.filter((job) => job.name === ENQUEUE)).toEqual([]);
		const failing = scheduled.find((job) => job.name === FAIL);
		expect(failing?.args['emailSendIds']).toHaveLength(20);
		const next = (
			await scheduledBy(t, () =>
				t.mutation(internal.campaigns.walkerCommit.failUnsendableSends, failing?.args as never)
			)
		).find((job) => job.name === FAIL);
		await t.mutation(internal.campaigns.walkerCommit.failUnsendableSends, next?.args as never);
		const failed = (await readState(t, campaignId)).sends.filter(
			(send) => send.status === 'failed'
		);
		expect(failed.map((send) => send.errorCode)).toEqual(
			Array.from({ length: 20 }, () => 'SENDER_DOMAIN_UNAVAILABLE')
		);
	});

	const loseAudience = {
		'its topic is gone': async (ctx, { topicId }) => {
			for await (const row of ctx.db
				.query('contactTopics')
				.withIndex('by_topic', (q) => q.eq('topicId', topicId))) {
				await ctx.db.delete(row._id);
			}
			await ctx.db.delete(topicId);
		},
		'the topic its segment filters on is gone': async (ctx, { topicId }) =>
			await ctx.db.delete(topicId),
	} satisfies Record<
		string,
		(ctx: MutationCtx, seeded: Awaited<ReturnType<typeof seedSending>>) => Promise<void>
	>;

	it.each([
		['its topic is gone', false],
		['the topic its segment filters on is gone', true],
	] as const)('stops the walk visibly when %s', async (cause, isSegment) => {
		const t = convexTest(schema, modules);
		const seeded = await seedSending(t, { recipients: 520, segment: isSegment });
		const { campaignId, topicId } = seeded;
		if (isSegment) {
			await t.run(async (ctx) => {
				const audience = (await ctx.db.get(campaignId))?.audience;
				if (audience?.kind !== 'segment') throw new Error('expected a segment campaign');
				await ctx.db.patch(audience.segmentId, {
					filters: {
						logic: 'AND',
						conditions: [{ kind: 'topic_membership', topicId, operator: 'equals' }],
					},
				});
			});
		}
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		await hop(t, campaignId);
		await t.run(async (ctx) => await loseAudience[cause](ctx, seeded));

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		expect(scheduled.filter((job) => job.name === ENQUEUE || job.name === HOP)).toEqual([]);
		const { job, sends } = await readState(t, campaignId);
		expect(sends).toHaveLength(500);
		expect(job).toMatchObject({ phase: 'done', audienceLostAt: Date.now() });
		expect(await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })).toMatchObject(
			{ kind: 'stopped', cause: 'audience', at: Date.now() }
		);
	});

	it('leaves out a contact who left the topic during the send without recording anything', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, topicId } = await seedSending(t, { recipients: 520 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		await hop(t, campaignId);
		await t.run(async (ctx) => {
			const last = await ctx.db
				.query('contactTopics')
				.withIndex('by_topic', (q) => q.eq('topicId', topicId))
				.order('desc')
				.first();
			await ctx.db.delete(last!._id);
		});

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		expect(scheduled.filter((job) => job.name === FAIL)).toEqual([]);
		const { job, sends } = await readState(t, campaignId);
		expect(sends).toHaveLength(519);
		expect(job?.audienceLostAt).toBeUndefined();
	});

	it('an empty audience completes the campaign in the same hop', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 0 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });

		const scheduled = await scheduledBy(t, () => hop(t, campaignId));

		expect(scheduled.filter((job) => job.name === ENQUEUE || job.name === HOP)).toEqual([]);
		const state = await readState(t, campaignId);
		expect(state.campaign?.status).toBe('sent');
		expect(state.job).toMatchObject({ phase: 'done', enqueuedCount: 0 });
		// A page that enqueued nobody leaves the daily count alone.
		expect(state.daily).toBeUndefined();
	});
});

describe('commitCampaignPage — a hop that lost its race writes nothing', () => {
	async function preparedJob(t: Harness, campaignId: Id<'campaigns'>) {
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		const { job } = await readState(t, campaignId);
		return job!;
	}

	function commit(
		t: Harness,
		campaignId: Id<'campaigns'>,
		read: { startedAt: number; cursor: string; hopNumber?: number }
	) {
		return t.mutation(internal.campaigns.walkerCommit.commitCampaignPage, {
			campaignId,
			read,
			buckets: [
				{
					envelope: { from: 'sender@example.com', subject: 'Hi', htmlContent: '<p>Hi</p>' },
					groups: [{ recipients: [] }],
				},
			],
			page: { nextCursor: 'next', pageCandidates: 1 },
			planDay: {
				planDayKey: '2026-10-31',
				enqueuedToday: 0,
				planDayIndex: 0,
				planTotalDays: 1,
				isPlanTruncated: false,
			},
		});
	}

	it('another hop already advanced the cursor', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 1 });
		const job = await preparedJob(t, campaignId);

		const scheduled = await scheduledBy(t, async () => {
			expect(
				await commit(t, campaignId, {
					startedAt: job.startedAt,
					cursor: 'elsewhere',
					hopNumber: job.hopNumber,
				})
			).toEqual({ kind: 'stale', reason: 'Another hop moved the walk during this one' });
		});

		expect(scheduled).toEqual([]);
		expect((await readState(t, campaignId)).job).toEqual(job);
	});

	it('the walk was reset under the hop', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 1 });
		const job = await preparedJob(t, campaignId);

		const result = await commit(t, campaignId, {
			startedAt: job.startedAt - 1,
			cursor: '',
			hopNumber: job.hopNumber,
		});

		expect(result.kind).toBe('stale');
		expect((await readState(t, campaignId)).job).toEqual(job);
	});

	it('the campaign left sending during the hop', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 1 });
		const job = await preparedJob(t, campaignId);
		await t.run(async (ctx) => ctx.db.patch(campaignId, { status: 'draft' }));

		const scheduled = await scheduledBy(t, async () => {
			expect(await commit(t, campaignId, { startedAt: job.startedAt, cursor: '' })).toEqual({
				kind: 'stale',
				reason: 'The walk stopped during the hop',
			});
		});

		expect(scheduled).toEqual([]);
		expect((await readState(t, campaignId)).job).toEqual(job);
	});

	it("a previous release's advance of a page this release committed counts nothing twice", async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, { recipients: 520 });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		await hop(t, campaignId);
		const committed = (await readState(t, campaignId)).job!;

		await t.mutation(internal.campaigns.sendJob.advanceSendJob, {
			campaignId,
			nextCursor: committed.cursor,
			pageEnqueued: 500,
			pageCandidates: 500,
		});

		expect((await readState(t, campaignId)).job).toEqual(committed);
	});
});

describe('one campaign has one chain of hops', () => {
	/** The hops a step scheduled, with the arguments the scheduler calls them with. */
	const hopsScheduledBy = async (t: Harness, step: () => Promise<unknown>) =>
		(await scheduledBy(t, step)).filter((job) => job.name === HOP).map((job) => job.args);

	const run = (t: Harness, args: Record<string, unknown> | undefined) =>
		t.action(internal.campaigns.send.resolveCampaignPage, args as never);

	async function startWalk(t: Harness, recipients = 1020) {
		const { campaignId } = await seedSending(t, { recipients });
		const [first] = await hopsScheduledBy(t, () =>
			t.action(internal.campaigns.send.startCampaignSend, { campaignId })
		);
		return { campaignId, first };
	}

	it('two overlapping holds whose suspension was lifted meanwhile leave one hop to go on', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await startWalk(t);
		const { hopNumber, startedAt, cursor } = (await readState(t, campaignId)).job!;
		const read = { startedAt, cursor, enqueuedCount: 0, hopNumber };

		const next = await hopsScheduledBy(t, async () => {
			await t.mutation(internal.campaigns.sendHold.holdSendWalk, { campaignId, read });
			await t.mutation(internal.campaigns.sendHold.holdSendWalk, { campaignId, read });
		});

		expect(next).toHaveLength(1);
		expect(await run(t, next[0])).toEqual({ done: false, pageEnqueued: 500 });
	});

	it('a resume takes over from the re-check that is still waiting', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, first } = await startWalk(t);
		await t.run(async (ctx) => {
			const settings = (await ctx.db.query('instanceSettings').first())!;
			await ctx.db.patch(settings._id, { featureFlags: { campaigns: true } });
		});
		await t.mutation(api.campaigns.sendPause.pause, { campaignId });
		const [recheck] = await hopsScheduledBy(t, () => run(t, first));
		const [resumed] = await hopsScheduledBy(t, () =>
			t.mutation(api.campaigns.sendPause.resume, { campaignId })
		);

		const [second] = await hopsScheduledBy(t, () => run(t, resumed));
		expect(await hopsScheduledBy(t, () => run(t, recheck))).toEqual([]);
		expect((await readState(t, campaignId)).sends).toHaveLength(500);

		await run(t, second);
		expect((await readState(t, campaignId)).sends).toHaveLength(1000);
	});

	it('retries without a provider do not add up', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, first } = await startWalk(t);
		const provider = process.env['EMAIL_PROVIDER'];
		vi.stubEnv('EMAIL_PROVIDER', undefined);
		// A hop of the previous release has no number and overlaps the first one.
		const retries = await hopsScheduledBy(t, async () => {
			await hop(t, campaignId);
			await run(t, first);
		});
		vi.stubEnv('EMAIL_PROVIDER', provider);

		expect(retries).toHaveLength(1);
		expect(await run(t, retries[0])).toEqual({ done: false, pageEnqueued: 500 });
	});

	it('a hold of the previous release keeps an ordered walk going', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await startWalk(t);
		const { _id, startedAt, cursor } = (await readState(t, campaignId)).job!;
		await t.run(async (ctx) => ctx.db.patch(_id, { hopNumber: undefined, engagementPass: 'high' }));

		const read = { startedAt, cursor };
		const next = await hopsScheduledBy(t, () =>
			t.mutation(internal.campaigns.sendHold.holdSendWalk, { campaignId, read })
		);

		expect(next).toEqual([{ campaignId, hopNumber: 1 }]);
	});

	it('a retry before the end of a park leaves nothing that hides the walk from the watchdog', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await startWalk(t);
		const { _id, startedAt, cursor, hopNumber } = (await readState(t, campaignId)).job!;
		await t.run(async (ctx) => ctx.db.patch(_id, { resumeAt: Date.now() + 86_400_000 }));

		await t.mutation(internal.campaigns.sendJob.retryHopLater, {
			campaignId,
			read: { startedAt, cursor, enqueuedCount: 0, hopNumber },
		});

		expect((await readState(t, campaignId)).job?.resumeAt).toBeUndefined();
	});

	it('a lost chain is picked up, and the hop it lost changes nothing when it turns up late', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, first } = await startWalk(t);
		const [lost] = await hopsScheduledBy(t, () => run(t, first));
		const redrive = () =>
			hopsScheduledBy(t, () => t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {}));
		expect(await redrive()).toEqual([]);

		vi.setSystemTime(Date.now() + 11 * 60 * 1000);
		const [found] = await redrive();
		// The hop it scheduled gets its time before the watchdog looks again.
		expect(await redrive()).toEqual([]);
		const [last] = await hopsScheduledBy(t, () => run(t, found));
		expect(await run(t, lost)).toEqual({ done: true, pageEnqueued: 0 });

		await run(t, last);
		const { job, sends } = await readState(t, campaignId);
		expect(job).toMatchObject({ phase: 'done', enqueuedCount: 1020 });
		expect(new Set(sends.map((send) => send.contactId)).size).toBe(1020);
		expect(sends).toHaveLength(1020);
	});

	it('a hop slower than the watchdog still moves the walk, and the re-run beside it stops', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, first } = await startWalk(t);
		const [slow] = await hopsScheduledBy(t, () => run(t, first));
		vi.setSystemTime(Date.now() + 11 * 60 * 1000);
		const [rerun] = await hopsScheduledBy(t, () =>
			t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {})
		);

		const next = await hopsScheduledBy(t, async () => {
			expect(await run(t, slow)).toEqual({ done: false, pageEnqueued: 500 });
			expect(await run(t, rerun)).toEqual({ done: true, pageEnqueued: 0 });
		});

		expect(next).toHaveLength(1);
		expect((await readState(t, campaignId)).sends).toHaveLength(1000);
	});
});

describe('sendCampaignWinnerToRemainder — what the winner phase writes', () => {
	it('freezes the segment, resets the job to an ab_winner walk and schedules one hop', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, {
			recipients: 2,
			segment: true,
			campaign: {
				isABTest: true,
				abTestStatus: 'winner_selected',
				abWinner: 'B',
				abWinnerSelectedAt: Date.now(),
				abTestConfig: {
					testType: 'subject',
					splitPercentage: 30,
					variantBSubject: 'Variant B {{firstName}}',
					winnerCriteria: 'manual',
				},
			},
		});
		// The test phase's finished walk, which the winner phase resets.
		await t.run(async (ctx) => {
			const campaign = await ctx.db.get(campaignId);
			await ctx.db.insert('campaignSendJobs', {
				campaignId,
				phase: 'done',
				variantMode: 'ab_test',
				testFraction: 0.3,
				splitPercentage: 30,
				cursor: 'test-phase-end',
				audience: campaign!.audience!,
				enqueuedCount: 7,
				totalCandidates: 9,
				planDayKey: '2026-10-30',
				enqueuedToday: 7,
				startedAt: Date.now() - 60_000,
				updatedAt: Date.now() - 60_000,
			});
		});

		let result: unknown;
		const scheduled = await scheduledBy(t, async () => {
			result = await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
				campaignId,
			});
		});

		expect(result).toEqual({ scheduled: true });
		expect(scheduled.map((job) => job.name)).toEqual([HOP]);
		expect(scheduled[0]!.args).toEqual({ campaignId, hopNumber: 1 });
		const state = await readState(t, campaignId);
		expect(state.campaign?.audience).toMatchObject({ kind: 'segment' });
		expect(
			state.campaign?.audience?.kind === 'segment' && state.campaign.audience.frozenFilters
		).toBeTruthy();
		expect(state.job).toMatchObject({
			phase: 'resolving',
			variantMode: 'ab_winner',
			winningVariant: 'B',
			splitPercentage: 30,
			testFraction: testFractionForSplit(30),
			cursor: '',
			enqueuedCount: 0,
			totalCandidates: 0,
			audience: state.campaign?.audience,
		});
		expect(state.job?.planDayKey).toBeUndefined();
		expect(state.job?.startedAt).toBe(Date.now());
	});

	it("a previous release's winner-phase reset leaves this release's winner walk alone", async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, {
			recipients: 520,
			campaign: {
				isABTest: true,
				abTestStatus: 'winner_selected',
				abWinner: 'A',
				abTestConfig: {
					testType: 'subject',
					splitPercentage: 50,
					variantBSubject: 'Variant B {{firstName}}',
					winnerCriteria: 'manual',
				},
			},
		});
		await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, { campaignId });
		await hop(t, campaignId);
		const walking = (await readState(t, campaignId)).job!;
		expect(walking.cursor).not.toBe('');

		await t.mutation(internal.campaigns.sendJob.createSendJob, {
			campaignId,
			audience: walking.audience,
			variantMode: 'ab_winner',
			testFraction: walking.testFraction,
			splitPercentage: 50,
			winningVariant: 'A',
		});

		expect((await readState(t, campaignId)).job).toEqual(walking);
	});

	it('writes nothing and schedules nothing when the winner is not declared', async () => {
		const t = convexTest(schema, modules);
		const { campaignId } = await seedSending(t, {
			recipients: 2,
			campaign: { isABTest: true, abTestStatus: 'testing' },
		});

		let result: unknown;
		const scheduled = await scheduledBy(t, async () => {
			result = await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
				campaignId,
			});
		});

		expect(result).toMatchObject({ scheduled: false, skipped: true });
		expect(scheduled).toEqual([]);
		expect((await readState(t, campaignId)).job).toBeNull();
	});
});

describe('View in browser — each reader opens the version they were sent', () => {
	const GERMAN = { subject: 'Hallo', htmlContent: '<p>Deutscher Text</p>' };

	async function seedArchiving(campaign: Record<string, unknown> = {}, recipients = 3) {
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const seeded = await seedSending(t, {
			recipients,
			campaign: { archiveEnabled: true, ...campaign },
		});
		await t.run(async (ctx) => {
			await ctx.db.patch(seeded.templateId, {
				supportedLanguages: ['en', 'de'],
				htmlTranslations: JSON.stringify({ de: GERMAN }),
			});
			// Every second reader prefers German; `w2` has no translation to get.
			for (const contact of await ctx.db.query('contacts').collect()) {
				const index = Number(/^w(\d+)@/.exec(contact.email ?? '')?.[1]);
				await ctx.db.patch(contact._id, {
					language: index === 2 ? 'fr' : index % 2 === 1 ? 'de' : 'en',
				});
			}
		});
		return { t, ...seeded };
	}

	/** The link each recipient of these enqueue jobs gets, by email address. */
	function linksOf(jobs: readonly Pending[]): Map<string, URL> {
		return new Map(
			jobs
				.filter((job) => job.name === ENQUEUE)
				.flatMap((job) =>
					(job.args['emails'] as Array<{ email: string }>).map(
						({ email }) => [email, new URL(job.args['viewInBrowserUrl'] as string)] as const
					)
				)
		);
	}

	/** What the archive page loads for a link: the token is the path, the rest the query. */
	async function open(t: Harness, link: URL) {
		const query = new URLSearchParams(link.searchParams);
		const token = query.get('token');
		query.delete('token');
		const response = await t.fetch(`/archive/${token}?${query}`, { method: 'GET' });
		const body = (await response.json()) as {
			data?: { html: string; subject: string; language?: string };
		};
		return { status: response.status, ...body.data };
	}

	const complete = (t: Harness, campaignId: Id<'campaigns'>) =>
		t.run(async (ctx) => ctx.db.patch(campaignId, { status: 'sent' }));

	it('shows a translated reader their translation, and everyone else the default', async () => {
		const { t, campaignId } = await seedArchiving();
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		const links = linksOf(await scheduledBy(t, () => hop(t, campaignId)));
		await complete(t, campaignId);

		expect(await open(t, links.get('w1@example.com')!)).toMatchObject({
			subject: 'Hallo',
			html: '<p>Deutscher Text</p>',
			language: 'de',
		});
		for (const email of ['w0@example.com', 'w2@example.com']) {
			expect(await open(t, links.get(email)!)).toMatchObject({
				subject: 'Hello ',
				html: '<p>Body for </p>',
				language: 'en',
			});
		}
	});

	it('keeps the Gmail promotion out of the copies, and sends it in every language', async () => {
		const { t, campaignId } = await seedArchiving({
			gmailPromotion: { description: '20% off', discountCode: 'INBOX20', timeZone: 'UTC' },
		});
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		const jobs = await scheduledBy(t, () => hop(t, campaignId));

		const enqueued = jobs.filter((job) => job.name === ENQUEUE).map((job) => job.args);
		expect(new Set(enqueued.map((args) => args['footerLanguage']))).toEqual(new Set(['de', 'en']));
		for (const args of enqueued) {
			expect(args['gmailPromotionMarkup']).toContain('"discountCode":"INBOX20"');
			expect(args['htmlContent']).not.toContain('INBOX20');
		}
		const { copies, campaign } = await t.run(async (ctx) => ({
			copies: await ctx.db.query('campaignArchiveCopies').collect(),
			campaign: await ctx.db.get(campaignId),
		}));
		expect(copies).toHaveLength(2);
		for (const html of [campaign!.archiveHtmlContent, ...copies.map((copy) => copy.htmlContent)]) {
			expect(html).not.toContain('INBOX20');
		}
	});

	it('shows A/B readers their own variant, during the test and after the winner went out', async () => {
		const { t, campaignId, templateId } = await seedArchiving(
			{ isABTest: true, abTestStatus: 'testing' },
			24
		);
		await t.run(async (ctx) => {
			const variantB = await ctx.db.insert(
				'emailTemplates',
				createTestEmailTemplate({
					status: 'published',
					subject: 'B',
					htmlContent: '<p>B body</p>',
					defaultLanguage: 'en',
					supportedLanguages: ['en', 'de'],
					htmlTranslations: JSON.stringify({
						de: { subject: 'B auf Deutsch', htmlContent: '<p>B Text</p>' },
					}),
				})
			);
			await ctx.db.patch(campaignId, {
				abTestConfig: {
					testType: 'content',
					splitPercentage: 25,
					variantBTemplateId: variantB,
					winnerCriteria: 'manual',
				},
			});
		});
		const htmlFor = {
			A: ['<p>Body for </p>', GERMAN.htmlContent],
			B: ['<p>B body</p>', '<p>B Text</p>'],
		};
		const expectOwnVersion = async (links: Map<string, URL>) => {
			const seen = new Set<string>();
			// One request per address: the endpoint limits requests per campaign token.
			const opened = new Map<string, string | undefined>();
			const { sends } = await readState(t, campaignId);
			for (const [email, link] of links) {
				const variant = sends.find((send) => send.contactEmail === email)!.abVariant!;
				const index = Number(/^w(\d+)@/.exec(email)![1]);
				const isGerman = index !== 2 && index % 2 === 1;
				if (!opened.has(link.href)) opened.set(link.href, (await open(t, link)).html);
				expect(opened.get(link.href)).toBe(htmlFor[variant][isGerman ? 1 : 0]);
				seen.add(`${variant}${isGerman}`);
			}
			return seen;
		};

		await t.run(async (ctx) =>
			ctx.db.patch(campaignId, { gmailPromotion: { description: '20% off', timeZone: 'UTC' } })
		);
		const expectPromoted = (jobs: readonly Pending[]) => {
			for (const job of jobs.filter(({ name }) => name === ENQUEUE)) {
				expect(job.args['gmailPromotionMarkup']).toContain('20% off');
			}
			return jobs;
		};
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
		const testLinks = linksOf(expectPromoted(await scheduledBy(t, () => hop(t, campaignId))));
		// The campaign stays `sending` until the winner went out, and the test
		// cohort already has its mail.
		expect((await readState(t, campaignId)).campaign?.status).toBe('sending');
		expect((await expectOwnVersion(testLinks)).size).toBe(4);

		await t.run(async (ctx) => {
			await ctx.db.patch(campaignId, { abTestStatus: 'winner_selected', abWinner: 'B' });
			// The winner goes out later, here after an edit of the test's other version.
			await ctx.db.patch(templateId, { htmlContent: '<p>Edited since</p>' });
		});
		await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, { campaignId });
		const winnerLinks = linksOf(expectPromoted(await scheduledBy(t, () => hop(t, campaignId))));
		expect(testLinks.size + winnerLinks.size).toBe(24);
		await complete(t, campaignId);

		expect(await expectOwnVersion(winnerLinks)).toEqual(new Set(['Bfalse', 'Btrue']));
		expect((await expectOwnVersion(testLinks)).size).toBe(4);
	});
});
