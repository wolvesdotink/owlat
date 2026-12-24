/**
 * Resume a campaign that paused itself (`pauseGuard.ts`).
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { recordAuditLog } from '../lib/auditLog';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { getLiveOrThrow } from '../lib/softDelete';
import { throwInvalidState } from '../_utils/errors';
import { campaignsMutation } from './_helpers';
import { activeSendPause } from './pauseGuard';
import { readSendJob } from './sendJob';
import { summarizeCampaignStats } from './statShards';

/**
 * Let a paused campaign go on. The walk continues at its cursor and skips every
 * contact that has a send row, and held mail leaves as the send it already is,
 * so nobody is mailed twice. The counters of this moment become the mark the
 * campaign is judged from (`decideCampaignPause`).
 */
export const resume = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, { campaignId }, session): Promise<null> => {
		requirePermission(
			hasPermission(session.role, 'campaigns:send'),
			'You do not have permission to resume campaigns'
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, 'Campaign');
		const pause = activeSendPause(campaign);
		if (!pause) throwInvalidState('Only a paused campaign can be resumed');

		const job = await readSendJob(ctx, campaignId);
		if (job?.holdExpiredAt !== undefined) {
			throwInvalidState('The campaign was paused for too long and its send has ended');
		}

		const now = Date.now();
		const stats = await summarizeCampaignStats(ctx.db, campaignId);
		await ctx.db.patch(campaignId, {
			sendPause: undefined,
			sendResume: {
				resumedAt: now,
				sent: stats.statsSent,
				complained: stats.statsComplained,
				refused: stats.statsAddressRefused,
			},
			updatedAt: now,
		});
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.send_resumed',
			resource: 'campaign',
			resourceId: campaignId,
			details: { reason: pause.reason, sent: pause.sent, count: pause.count },
		});

		// A held walk re-checks every few minutes; the person is waiting now. The
		// re-check already scheduled may overlap this hop, and the page commit lets
		// only one of the two write.
		if (job?.phase === 'resolving' && job.holdStartedAt !== undefined) {
			await ctx.db.patch(job._id, {
				holdStartedAt: undefined,
				resumeAt: undefined,
				updatedAt: now,
			});
			await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
		}
		return null;
	},
});
