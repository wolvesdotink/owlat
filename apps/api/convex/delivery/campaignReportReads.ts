/**
 * How the campaign report reads a campaign of any size. Not a Convex function
 * module: `sends.ts`, `sendFailures.ts` and `campaigns/abTest.ts` read through it.
 *
 * One query may read only so many rows. A campaign whose sends all fit is counted
 * from them. A larger one takes its totals from the sharded counters and its lists
 * from an index, and a breakdown neither can give covers a sample, whose size the
 * query returns (`sampleSize`) so the page can say so.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { readSendJob } from '../campaigns/sendJob';
import { summarizeCampaignStats } from '../campaigns/statShards';
import type { CampaignStatField } from '../lib/validators/campaigns';
import { hasReachedDelivered } from './sendEngagement';

/** The most `emailSends` rows one report query counts. */
export const CAMPAIGN_REPORT_SEND_SCAN_LIMIT = 10_000;

export type CampaignCounters = Readonly<Record<CampaignStatField, number>>;

/** A campaign's live counters, and all its sends when one query can read them. */
export interface CampaignSends {
	readonly counters: CampaignCounters;
	/** `null` when there are more than `CAMPAIGN_REPORT_SEND_SCAN_LIMIT`. */
	readonly all: Doc<'emailSends'>[] | null;
}

export async function readCampaignSends(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<CampaignSends> {
	const [counters, job] = await Promise.all([
		summarizeCampaignStats(ctx.db, campaignId),
		readSendJob(ctx, campaignId),
	]);
	// Each of these alone proves that the rows would not fit, before reading them.
	const settled = counters.statsSent + counters.statsFailed + counters.statsCancelled;
	const enqueued = (job && enqueuedBy(job)) ?? job?.enqueuedCount ?? 0;
	if (Math.max(settled, enqueued) > CAMPAIGN_REPORT_SEND_SCAN_LIMIT) {
		return { counters, all: null };
	}
	const sends = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
		.take(CAMPAIGN_REPORT_SEND_SCAN_LIMIT + 1);
	return { counters, all: sends.length > CAMPAIGN_REPORT_SEND_SCAN_LIMIT ? null : sends };
}

/**
 * Sends that ever reached delivered, from the counters. A click or an open is
 * delivery evidence too (`sendEngagement.ts`), and the delivered counter of an
 * early campaign can lack the sends only an open vouched for.
 */
export function deliveredOf(counters: CampaignCounters): number {
	return Math.max(counters.statsDelivered, counters.statsOpened, counters.statsClicked);
}

/**
 * Everyone the campaign's walk enqueued, or `null` when the job cannot say: the
 * walk of an A/B winner counts only the rest of the audience, and a row without
 * `testEnqueuedCount` does not know how large the test group was.
 */
function enqueuedBy(job: Doc<'campaignSendJobs'>): number | null {
	if (job.variantMode !== 'ab_winner') return job.enqueuedCount;
	return job.testEnqueuedCount === undefined ? null : job.testEnqueuedCount + job.enqueuedCount;
}

/** Everyone a campaign too large to count row by row was addressed to, without the withdrawn mail. */
export async function countRecipients(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>,
	counters: CampaignCounters
): Promise<number> {
	const job = await readSendJob(ctx, campaignId);
	const enqueued = job ? enqueuedBy(job) : null;
	if (enqueued !== null) return enqueued - counters.statsCancelled;
	const queued = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued')
		)
		.take(CAMPAIGN_REPORT_SEND_SCAN_LIMIT);
	return counters.statsSent + counters.statsFailed + queued.length;
}

type Engagement = 'opened' | 'clicked';

/** The newest `limit` sends a reader opened or clicked, newest engagement first. */
export async function readEngagedSends(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>,
	engagement: Engagement,
	limit: number
): Promise<Doc<'emailSends'>[]> {
	const count = Math.min(limit, CAMPAIGN_REPORT_SEND_SCAN_LIMIT);
	const sends = ctx.db.query('emailSends');
	return engagement === 'opened'
		? await sends
				.withIndex('by_campaign_and_opened_at', (q) =>
					q.eq('campaignId', campaignId).gt('openedAt', undefined)
				)
				.order('desc')
				.take(count)
		: await sends
				.withIndex('by_campaign_and_clicked_at', (q) =>
					q.eq('campaignId', campaignId).gt('clickedAt', undefined)
				)
				.order('desc')
				.take(count);
}

/**
 * How many of the first recipients a breakdown of a campaign too large to count
 * row by row covers; `null` when it covers every open or click.
 */
export function breakdownSampleSize(
	counters: CampaignCounters,
	engagement: Engagement
): number | null {
	const engaged = engagement === 'opened' ? counters.statsOpened : counters.statsClicked;
	return engaged > CAMPAIGN_REPORT_SEND_SCAN_LIMIT ? CAMPAIGN_REPORT_SEND_SCAN_LIMIT : null;
}

/** The sends a breakdown of the opens or clicks is counted from. */
export interface BreakdownSends {
	readonly sends: Doc<'emailSends'>[];
	/** The delivered count that `sends` is a share of. */
	readonly delivered: number;
	/** How many of the first recipients `sends` covers; `null` when it covers everyone. */
	readonly sampleSize: number | null;
}

/**
 * Every opened or clicked send, or the first recipients when those are too many
 * as well: a sample of recipients keeps the shape of the opens over time and the
 * rates per link, which the newest opens alone would not.
 */
export async function readBreakdownSends(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>,
	engagement: Engagement
): Promise<BreakdownSends> {
	const { counters, all } = await readCampaignSends(ctx, campaignId);
	if (all) return { sends: all, delivered: countDelivered(all), sampleSize: null };
	const sampleSize = breakdownSampleSize(counters, engagement);
	if (sampleSize === null) {
		return {
			sends: await readEngagedSends(ctx, campaignId, engagement, CAMPAIGN_REPORT_SEND_SCAN_LIMIT),
			delivered: deliveredOf(counters),
			sampleSize: null,
		};
	}
	const sends = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
		.take(sampleSize);
	return { sends, delivered: countDelivered(sends), sampleSize };
}

function countDelivered(sends: readonly Doc<'emailSends'>[]): number {
	return sends.filter(hasReachedDelivered).length;
}
