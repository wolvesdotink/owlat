import { convexTest } from 'convex-test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import {
	createTestCampaign,
	createTestContact,
	createTestEmailSend,
	flushScheduled,
} from './factories';
import { openSendJob } from '../campaigns/sendJob';
import { bumpCampaignStats, summarizeCampaignStats } from '../campaigns/statShards';
import type { CampaignStatField } from '../lib/validators/campaigns';
import schema from '../schema';
import { CAMPAIGN_REPORT_SEND_SCAN_LIMIT } from '../delivery/campaignReportReads';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
	};
});

const modules = import.meta.glob('../**/*.*s');

afterEach(async () => {
	await flushScheduled();
});

const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 2, 9);
/** One more than a query may count, so nothing can be read off all rows. */
const ROWS = CAMPAIGN_REPORT_SEND_SCAN_LIMIT + 1;

async function insertCampaign(
	ctx: MutationCtx,
	counters: Partial<Record<CampaignStatField, number>>,
	fields: Record<string, unknown> = {}
) {
	const campaignId = await ctx.db.insert(
		'campaigns',
		createTestCampaign({ status: 'sent', ...fields })
	);
	await bumpCampaignStats(ctx, campaignId, counters);
	const contactId = await ctx.db.insert('contacts', createTestContact());
	const insertSend = async (overrides: Record<string, unknown>) =>
		await ctx.db.insert(
			'emailSends',
			createTestEmailSend({ campaignId, contactId, status: 'sent', ...overrides })
		);
	return { campaignId, insertSend };
}

describe('the report of a campaign with more sends than one query reads', () => {
	const t = convexTest(schema, modules);
	let campaignId: Id<'campaigns'>;
	// The readers who opened or clicked are the last recipients.
	const OPENED = 12;
	const CLICKED = 3;

	beforeAll(async () => {
		campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(ctx, {
				statsSent: ROWS,
				statsFailed: 40,
				statsBounced: 7,
				statsDelivered: ROWS - 7,
				statsOpened: OPENED,
				statsClicked: CLICKED,
				statsAutomatedOpened: 5,
			});
			for (let i = 0; i < ROWS; i++) {
				const reader = i - (ROWS - OPENED);
				const openedAt = START + reader * HOUR;
				await insertSend({
					deliveredAt: START,
					...(reader >= 0 ? { status: 'opened', openedAt, contactEmail: `r${reader}@x.com` } : {}),
					...(reader >= OPENED - CLICKED
						? {
								status: 'clicked',
								clickedAt: openedAt,
								clickedLinks: [{ url: 'https://example.com/', clickedAt: openedAt }],
							}
						: {}),
				});
			}
			return campaignId;
		});
	});

	it('counts every recipient', async () => {
		expect(await t.query(api.delivery.sends.getStatsByCampaign, { campaignId })).toMatchObject({
			total: ROWS + 40,
			queued: 0,
			failed: 40,
			delivered: ROWS - 7,
			bounced: 7,
			uniqueOpens: OPENED,
			uniqueClicks: CLICKED,
			automatedOpens: 5,
			opensTimelineSampleSize: null,
		});
	});

	it('lists the readers among the last recipients, newest first', async () => {
		const opened = await t.query(api.delivery.sends.getOpenedContacts, {
			campaignId,
			limit: 5,
			offset: 10,
		});
		expect(opened.sends.map((send) => send.contact.email)).toEqual(['r1@x.com', 'r0@x.com']);
		expect(opened).toMatchObject({ total: OPENED, hasMore: false });
		const clicked = await t.query(api.delivery.sends.getClickedContacts, { campaignId, limit: 2 });
		expect(clicked.sends.map((send) => send.contact.email)).toEqual(['r11@x.com', 'r10@x.com']);
		expect(clicked).toMatchObject({ total: CLICKED, hasMore: true });
	});

	it('breaks down every open and click', async () => {
		const timeline = await t.query(api.delivery.sends.getOpensTimeline, { campaignId });
		expect(timeline).toHaveLength(OPENED);
		expect(await t.query(api.delivery.sends.getLinkClickStats, { campaignId })).toMatchObject({
			links: [{ url: 'https://example.com/', clicks: CLICKED, uniqueClickers: CLICKED }],
			totalDelivered: ROWS - 7,
			sampleSize: null,
		});
	});
});

describe('the breakdowns of a campaign with more opens and clicks than one query reads', () => {
	it('cover the first recipients and say how many', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(ctx, {
				statsSent: 90_000,
				statsDelivered: 90_000,
				statsOpened: 30_000,
				statsClicked: 20_000,
			});
			await insertSend({ deliveredAt: START, openedAt: START, clickedAt: START });
			await insertSend({ deliveredAt: START });
			return campaignId;
		});

		const sampleSize = CAMPAIGN_REPORT_SEND_SCAN_LIMIT;
		expect(await t.query(api.delivery.sends.getOpensTimeline, { campaignId })).toEqual([
			{ timestamp: START, count: 1 },
		]);
		expect(await t.query(api.delivery.sends.getStatsByCampaign, { campaignId })).toMatchObject({
			opensTimelineSampleSize: sampleSize,
		});
		// The list ends with its rows, also when the counter knows of more.
		expect(
			await t.query(api.delivery.sends.getClickedContacts, { campaignId, limit: 1 })
		).toMatchObject({ total: 20_000, hasMore: false });
		// The share is of the same recipients, not of everyone.
		expect(await t.query(api.delivery.sends.getLinkClickStats, { campaignId })).toMatchObject({
			totalDelivered: 2,
			sampleSize,
		});
	});
});

describe('recipients of a large campaign that is still sending', () => {
	const recipients = async (
		variantMode: 'plain' | 'ab_test' | 'ab_winner',
		enqueuedCount: number,
		testEnqueuedCount?: number
	) => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(
				ctx,
				{ statsSent: 11_000, statsFailed: 100, statsCancelled: 50 },
				{ status: 'sending' }
			);
			await insertSend({ status: 'queued' });
			await ctx.db.insert('campaignSendJobs', {
				campaignId,
				phase: 'resolving',
				variantMode,
				cursor: 'next',
				audience: { kind: 'topic', topicId: await insertTopic(ctx) },
				enqueuedCount,
				testEnqueuedCount,
				totalCandidates: enqueuedCount,
				startedAt: START,
				updatedAt: START,
			});
			return campaignId;
		});
		return await t.query(api.delivery.sends.getStatsByCampaign, { campaignId });
	};
	const insertTopic = async (ctx: MutationCtx) =>
		await ctx.db.insert('topics', {
			name: 'News',
			description: '',
			isDefault: false,
			createdAt: START,
		});

	it('are the ones the walk has queued, without the withdrawn mail', async () => {
		const all = { total: 30_000, queued: 18_900 };
		expect(await recipients('plain', 30_050)).toMatchObject(all);
		expect(await recipients('ab_test', 30_050)).toMatchObject(all);
		expect(await recipients('ab_winner', 25_050, 5_000)).toMatchObject(all);
	});

	it('keep what was enqueued before when the winner phase resets the walk, also when it opens twice', async () => {
		const t = convexTest(schema, modules);
		const job = await t.run(async (ctx) => {
			const { campaignId } = await insertCampaign(ctx, {}, { status: 'sending' });
			const audience = { kind: 'topic' as const, topicId: await insertTopic(ctx) };
			const open = (variantMode: 'ab_test' | 'ab_winner') =>
				openSendJob(ctx, { campaignId, audience, variantMode, now: START });
			await ctx.db.patch(await open('ab_test'), { enqueuedCount: 5_000 });
			await ctx.db.patch(await open('ab_winner'), { enqueuedCount: 700 });
			const winner = await ctx.db.get(await open('ab_winner'));
			// A new send starts over.
			return { winner, next: await ctx.db.get(await open('ab_test')) };
		});
		expect(job.winner).toMatchObject({ enqueuedCount: 0, testEnqueuedCount: 5_700 });
		expect(job.next?.testEnqueuedCount).toBeUndefined();
	});

	it('are counted without the walk of an A/B winner that does not know its test group', async () => {
		expect(await recipients('ab_winner', 9_000)).toMatchObject({ total: 11_101, queued: 1 });
	});
});

describe('the failures of a campaign that failed for more recipients than one query reads', () => {
	it('have the full total and say that the reasons cover the newest', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(ctx, { statsFailed: 25_000 });
			for (let i = 0; i < ROWS; i++) {
				await insertSend({ status: 'failed', failedAt: START, errorCode: 'AUTH_FAILED' });
			}
			return campaignId;
		});

		const summary = await t.query(api.delivery.sendFailures.getFailureSummary, { campaignId });
		expect(summary.failed).toMatchObject({
			total: 25_000,
			sampleSize: CAMPAIGN_REPORT_SEND_SCAN_LIMIT,
			reasons: [{ errorCode: 'AUTH_FAILED', count: CAMPAIGN_REPORT_SEND_SCAN_LIMIT }],
		});
		expect(summary.bounced).toEqual({ total: 0, sampleSize: null, reasons: [] });
	});
});

describe('A/B variants with more sends than one query reads', () => {
	const abStats = async (counters: Partial<Record<CampaignStatField, number>>, rowsOfA: number) => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(ctx, counters, {
				isABTest: true,
				abTestStatus: 'testing',
			});
			for (let i = 0; i < rowsOfA; i++) await insertSend({ abVariant: 'A', deliveredAt: START });
			await insertSend({ abVariant: 'B', status: 'opened', openedAt: START });
			return campaignId;
		});
		return await t.query(api.campaigns.abTest.getABTestStats, { campaignId });
	};

	it('are compared by their counters', async () => {
		const stats = await abStats(
			{
				statsSent: 20_001,
				statsVariantASent: 20_000,
				statsVariantADelivered: 16_000,
				statsVariantAOpened: 4_000,
				statsVariantAClicked: 800,
				statsVariantBSent: 1,
				statsVariantBDelivered: 1,
				statsVariantBOpened: 1,
			},
			1
		);
		expect(stats?.variantA).toEqual({
			sent: 20_000,
			delivered: 16_000,
			opened: 4_000,
			clicked: 800,
			openRate: 25,
			clickRate: 5,
			sampleSize: null,
		});
		expect(stats?.variantB).toMatchObject({ sent: 1, openRate: 100, sampleSize: null });
	});

	it('get their counters from the send lifecycle', async () => {
		const t = convexTest(schema, modules);
		const { campaignId, id } = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(ctx, {}, { isABTest: true });
			return { campaignId, id: await insertSend({ status: 'queued', abVariant: 'B' }) };
		});
		const at = Date.now();
		for (const transition of [
			{ to: 'sent' as const, at, providerMessageId: 'message-1' },
			{ to: 'opened' as const, at: at + HOUR },
			{ to: 'clicked' as const, at: at + 2 * HOUR, url: 'https://example.com/' },
		]) {
			await t.mutation(internal.delivery.sendLifecycle.transition, {
				send: { kind: 'campaign', id },
				transition,
			});
		}
		expect(
			await t.run(async (ctx) => await summarizeCampaignStats(ctx.db, campaignId))
		).toMatchObject({
			statsSent: 1,
			statsVariantASent: 0,
			statsVariantBSent: 1,
			statsVariantBDelivered: 1,
			statsVariantBOpened: 1,
			statsVariantBClicked: 1,
		});
	});

	it('count only mail that went out, from the rows as from the counters', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(
				ctx,
				{ statsSent: 3, statsFailed: 3 },
				{ isABTest: true, abTestStatus: 'testing' }
			);
			for (const send of [
				{ status: 'sent' },
				{ status: 'queued' },
				{ status: 'cancelled' },
				{ status: 'failed', sentAt: undefined, errorCode: 'AUTH_FAILED' },
				{ status: 'failed', sentAt: START, errorCode: 'EXPIRED' },
				{ status: 'failed', sentAt: undefined, errorCode: 'ambiguous_post_data' },
			]) {
				await insertSend({ abVariant: 'A', ...send });
			}
			return campaignId;
		});
		const stats = await t.query(api.campaigns.abTest.getABTestStats, { campaignId });
		expect(stats?.variantA.sent).toBe(3);
	});

	it('say what they cover when the campaign was sent before variants were counted', async () => {
		const stats = await abStats({ statsSent: ROWS + 1 }, ROWS);
		expect(stats?.variantA).toMatchObject({
			sent: CAMPAIGN_REPORT_SEND_SCAN_LIMIT,
			sampleSize: CAMPAIGN_REPORT_SEND_SCAN_LIMIT,
		});
		expect(stats?.variantB).toMatchObject({ sent: 1, sampleSize: null });
	});

	it('say nothing about a part while no mail has gone out', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const { campaignId, insertSend } = await insertCampaign(
				ctx,
				{},
				{ isABTest: true, abTestStatus: 'testing' }
			);
			for (let i = 0; i < ROWS; i++) await insertSend({ abVariant: 'A', status: 'queued' });
			return campaignId;
		});
		const stats = await t.query(api.campaigns.abTest.getABTestStats, { campaignId });
		expect(stats?.variantA).toMatchObject({ sent: 0, sampleSize: null });
	});
});
