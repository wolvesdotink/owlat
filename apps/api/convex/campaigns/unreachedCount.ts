/**
 * Unreached count (module): how many people a paused campaign still has to
 * reach, so its page can say how many are waiting.
 *
 * The walk does not know: its audience has no size until the last page is read,
 * and an A/B test leaves the rest of the audience to a later walk. So a pause
 * starts a count (`pauseGuard.ts:startUnreachedCount`) over the same pages the
 * walk reads, with the same eligibility, of the contacts that have no send row
 * yet. One page per step, and the running total is a floor until the last one.
 *
 * It reads and counts only; who is mailed after a resume is decided again by the
 * walk. Mail that has a row but is still queued is counted after it, for a queue
 * too long to read at once (`unsentMail.ts`).
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { COUNT_PAGE_SIZE, resolveRecipientPageImpl } from './audienceResolution';
import { readSendJob } from './sendJob';
import { makeVariantBucketer } from './sendPlanning';

/** Queued rows counted per step. */
const QUEUED_PAGE_SIZE = 1_000;

type UnreachedCount = NonNullable<Doc<'campaignSendJobs'>['unreached']>;

/**
 * Count one page and schedule the next: the audience first, then the mail that
 * is queued. A resume, or a new walk, ends the count. A cancel does not end the
 * count of the audience, which it still has to name; its queue empties by itself
 * and is counted as it does (`statsCancelled`).
 */
export const countPage = internalMutation({
	args: { campaignId: v.id('campaigns'), startedAt: v.number() },
	handler: async (ctx, { campaignId, startedAt }): Promise<null> => {
		const job = await readSendJob(ctx, campaignId);
		const unreached = job?.unreached;
		if (!job || !unreached || unreached.startedAt !== startedAt) return null;
		const campaign = await ctx.db.get(campaignId);
		if (!campaign) return null;

		let counted: UnreachedCount;
		if (!unreached.isComplete) counted = await countAudiencePage(ctx, job, unreached);
		else if (!unreached.queued?.isComplete && !campaign.sendCancel) {
			counted = await countQueuedPage(ctx, campaignId, unreached);
		} else return null;

		await ctx.db.patch(job._id, { unreached: counted });
		if (counted.isComplete && campaign.sendCancel) {
			await ctx.db.patch(campaignId, {
				sendCancel: { ...campaign.sendCancel, unreached: counted.count },
			});
		}
		await ctx.scheduler.runAfter(0, internal.campaigns.unreachedCount.countPage, {
			campaignId,
			startedAt,
		});
		return null;
	},
});

async function countAudiencePage(
	ctx: MutationCtx,
	job: Doc<'campaignSendJobs'>,
	unreached: UnreachedCount
): Promise<UnreachedCount> {
	const { campaignId } = job;
	const page = await resolveRecipientPageImpl(ctx, {
		audience: job.audience,
		cursor: unreached.cursor,
		numItems: COUNT_PAGE_SIZE,
		// The pass without a bar: everyone eligible who has no send row.
		engagement: { campaignId, pass: 'everyone', walkStartedAt: job.startedAt },
	});
	let waiting = page.recipients;
	if (unreached.isRemainderOnly) {
		const bucketFor = makeVariantBucketer({
			variantMode: 'ab_winner',
			campaignId,
			testFraction: job.testFraction ?? 0,
		});
		waiting = waiting.filter((recipient) => bucketFor(recipient._id) !== null);
	}
	return {
		...unreached,
		cursor: page.nextCursor ?? unreached.cursor,
		count: unreached.count + waiting.length,
		isComplete: page.nextCursor === null,
	};
}

async function countQueuedPage(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	unreached: UnreachedCount
): Promise<UnreachedCount> {
	const page = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status_and_provider', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
		)
		.paginate({ cursor: unreached.queued?.cursor ?? null, numItems: QUEUED_PAGE_SIZE });
	return {
		...unreached,
		queued: {
			cursor: page.continueCursor,
			count: (unreached.queued?.count ?? 0) + page.page.length,
			isComplete: page.isDone,
		},
	};
}
