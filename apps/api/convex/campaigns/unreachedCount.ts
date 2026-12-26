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
 * walk. Mail that has a row but is still queued is counted apart
 * (`sendPause.ts:getUnsentMail`).
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalMutation } from '../lib/writeFence';
import { COUNT_PAGE_SIZE, resolveRecipientPageImpl } from './audienceResolution';
import { readSendJob } from './sendJob';
import { makeVariantBucketer } from './sendPlanning';

/** Count one page and schedule the next. A resume, or a new walk, ends the count. */
export const countPage = internalMutation({
	args: { campaignId: v.id('campaigns'), startedAt: v.number() },
	handler: async (ctx, { campaignId, startedAt }): Promise<null> => {
		const job = await readSendJob(ctx, campaignId);
		const unreached = job?.unreached;
		if (!job || !unreached || unreached.startedAt !== startedAt || unreached.isComplete) {
			return null;
		}
		const page = await resolveRecipientPageImpl(ctx, {
			audience: job.audience,
			cursor: unreached.cursor,
			numItems: COUNT_PAGE_SIZE,
			// The pass without a bar: everyone eligible who has no send row.
			engagement: { campaignId, pass: 'everyone', walkStartedAt: job.startedAt },
		});
		// A winner's walk skips the test group, also those the test never mailed.
		let waiting = page.recipients;
		if (job.variantMode === 'ab_winner') {
			const bucketFor = makeVariantBucketer({
				variantMode: 'ab_winner',
				campaignId,
				testFraction: job.testFraction ?? 0,
			});
			waiting = waiting.filter((recipient) => bucketFor(recipient._id) !== null);
		}
		await ctx.db.patch(job._id, {
			unreached: {
				startedAt,
				cursor: page.nextCursor ?? unreached.cursor,
				count: unreached.count + waiting.length,
				isComplete: page.nextCursor === null,
			},
		});
		if (page.nextCursor !== null) {
			await ctx.scheduler.runAfter(0, internal.campaigns.unreachedCount.countPage, {
				campaignId,
				startedAt,
			});
		}
		return null;
	},
});
