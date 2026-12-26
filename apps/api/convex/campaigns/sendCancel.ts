/**
 * A person cancels the rest of a paused campaign. Final: whoever has not been
 * mailed yet never is.
 *
 * Only a paused campaign can be cancelled. A pause stops the mail at once, and
 * then the number of people the confirmation names no longer moves.
 *
 * The campaign ends as `sent` and keeps `sendCancel`: its report, archive page
 * and statistics are those of a sent campaign, to fewer people. `cancelled` is
 * the status of a campaign that never started.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { recordAuditLog } from '../lib/auditLog';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { getLiveOrThrow } from '../lib/softDelete';
import { throwInvalidState } from '../_utils/errors';
import { campaignsMutation } from './_helpers';
import { activeSendPause, hasMailToHold, startUnreachedCount } from './pauseGuard';
import { readSendJob } from './sendJob';
import { isSendPrepared } from './sendPlanning';
import { summarizeCampaignStats } from './statShards';

/**
 * Cancel what a paused campaign has not sent. Once this commits, the walker
 * writes no page (`decideHopStart`), no A/B winner is sent to the rest
 * (`commitWinnerRemainder`), and the worker refuses the queued mail it still
 * gets (`marketingDispatchGate.ts`). Queued mail nobody has tried to send is
 * withdrawn in batches (`cancelledSends.ts`).
 *
 * `isCancelled: false`: someone resumed it, its last mail left, or its pause ran
 * out, between the page and the click. Nobody is left to cancel then.
 */
export const cancelRest = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, { campaignId }, session): Promise<{ isCancelled: boolean }> => {
		requirePermission(
			hasPermission(session.role, 'campaigns:send'),
			'You do not have permission to cancel campaigns'
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, 'Campaign');
		if (campaign.sendCancel) return { isCancelled: true };
		const pause = activeSendPause(campaign);
		if (!pause || !(await hasMailToHold(ctx, campaign))) return { isCancelled: false };
		if (!isSendPrepared(campaign, await readSendJob(ctx, campaignId))) {
			throwInvalidState('The campaign is still being prepared. Cancel it in a moment.');
		}

		// Before the walk ends below: whom to count depends on where it stands.
		await startUnreachedCount(ctx, campaignId);
		const job = (await readSendJob(ctx, campaignId))!;
		const now = Date.now();
		if (job.phase === 'resolving') {
			await ctx.db.patch(job._id, { phase: 'done', resumeAt: undefined, updatedAt: now });
		}
		await ctx.db.patch(campaignId, {
			sendPause: undefined,
			sendCancel: {
				cancelledAt: now,
				cancelledBy: session.userId,
				...(job.unreached?.isComplete ? { unreached: job.unreached.count } : {}),
			},
			updatedAt: now,
		});
		const { statsSent } = await summarizeCampaignStats(ctx.db, campaignId);
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.send_cancelled',
			resource: 'campaign',
			resourceId: campaignId,
			details: { sent: statsSent, pauseReason: pause.reason },
		});
		await ctx.scheduler.runAfter(0, internal.campaigns.cancelledSends.withdrawQueuedSends, {
			campaignId,
		});
		return { isCancelled: true };
	},
});
