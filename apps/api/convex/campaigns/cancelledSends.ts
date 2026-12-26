/**
 * Withdraw the queued mail of a cancelled campaign (`sendCancel.ts`), one batch
 * per step, so an audience of any size is settled in bounded transactions.
 *
 * Only mail nobody has tried to send. Every attempt first stamps
 * `firstAttemptAt` on the still-queued row (`delivery/routingReentry.ts`), so a
 * row without the stamp has not left, and withdrawing it makes any attempt
 * that comes later fail that check. A row with the stamp may be with a relay
 * whose answer is missing. The worker settles those: it withdraws the ones that
 * come back for another attempt and lets the others run to their own end.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { applySendTransition } from '../delivery/sendLifecycle';
import { internalMutation } from '../lib/writeFence';

/** Rows read per step. Each withdrawn one costs a few small reads and two writes. */
const WITHDRAW_BATCH_SIZE = 200;

export const withdrawQueuedSends = internalMutation({
	args: { campaignId: v.id('campaigns'), cursor: v.optional(v.string()) },
	handler: async (ctx, { campaignId, cursor }): Promise<null> => {
		const page = await ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_status_and_provider', (q) =>
				q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
			)
			.paginate({ cursor: cursor ?? null, numItems: WITHDRAW_BATCH_SIZE });
		const at = Date.now();
		for (const send of page.page) {
			if (send.firstAttemptAt !== undefined) continue;
			await applySendTransition(
				ctx,
				{ kind: 'campaign', id: send._id },
				{ to: 'cancelled', at },
				{ isCompletionCheckedByCaller: true }
			);
		}
		if (page.isDone) {
			await ctx.runMutation(internal.campaigns.lifecycle.reconcileCampaignCompletion, {
				campaignId,
			});
			return null;
		}
		await ctx.scheduler.runAfter(0, internal.campaigns.cancelledSends.withdrawQueuedSends, {
			campaignId,
			cursor: page.continueCursor,
		});
		return null;
	},
});
