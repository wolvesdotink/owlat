/**
 * A person pauses a sending campaign, sees what waits, and lets it go on. The
 * same pause a campaign puts on itself (`pauseGuard.ts`), and the same resume.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { recordAuditLog } from '../lib/auditLog';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { getLive, getLiveOrThrow } from '../lib/softDelete';
import { readSendingHold } from '../workspaces/abuseGate';
import { throwInvalidState } from '../_utils/errors';
import { campaignsMutation, campaignsQuery } from './_helpers';
import { activeSendPause, hasMailToHold, startUnreachedCount } from './pauseGuard';
import { readSendJob } from './sendJob';
import { summarizeCampaignStats } from './statShards';

/** Queued sends read to say how many wait; more than this are shown as "at least". */
const UNSENT_READ_LIMIT = 2_000;

/**
 * Hold a sending campaign's remaining mail until a person resumes it. The
 * worker asks for a pause before every envelope and the walker before every
 * page and in every page commit, so nothing is handed to a mail server that had
 * not passed the worker's check when this committed.
 *
 * A campaign that is already paused, by itself or by someone else, stays as it
 * is. `isPaused: false`: every mail is already out, or a hold that lasted too long
 * ended the send, so there is nothing to hold.
 */
export const pause = campaignsMutation({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, { campaignId }, session): Promise<{ isPaused: boolean }> => {
		requirePermission(
			hasPermission(session.role, 'campaigns:send'),
			'You do not have permission to pause campaigns'
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, 'Campaign');
		// The last mail can leave between the click and this call.
		if (campaign.status === 'sent') return { isPaused: false };
		if (campaign.status !== 'sending') {
			throwInvalidState('Only a campaign that is sending can be paused');
		}
		if (campaign.sendPause) return { isPaused: true };
		if (!(await hasMailToHold(ctx, campaign))) return { isPaused: false };

		const pausedAt = Date.now();
		const { statsSent } = await summarizeCampaignStats(ctx.db, campaignId);
		await ctx.db.patch(campaignId, {
			sendPause: {
				reason: 'manual',
				pausedAt,
				sent: statsSent,
				count: 0,
				pausedBy: session.userId,
			},
			updatedAt: pausedAt,
		});
		await startUnreachedCount(ctx, campaignId);
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.send_paused',
			resource: 'campaign',
			resourceId: campaignId,
			details: { reason: 'manual', sent: statsSent, count: 0 },
		});
		return { isPaused: true };
	},
});

/**
 * Let a paused campaign go on. The walk continues at its cursor and skips every
 * contact that has a send row, and held mail leaves as the send it already is,
 * so nobody is mailed twice.
 *
 * After a pause on its own numbers, the counters of this moment become the mark
 * the campaign is judged from (`decideCampaignPause`): the person has seen them.
 * After a person's pause the old mark stays, because nobody has.
 *
 * `pausedAt` names the pause the person was looking at. Complaints can turn a
 * person's pause into the campaign's own between the page and the click, and
 * whoever ends that one has to have seen its numbers: `isResumed: false`.
 */
export const resume = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		// Optional: a page loaded before this argument existed does not send it.
		pausedAt: v.optional(v.number()),
	},
	handler: async (ctx, { campaignId, pausedAt }, session): Promise<{ isResumed: boolean }> => {
		requirePermission(
			hasPermission(session.role, 'campaigns:send'),
			'You do not have permission to resume campaigns'
		);
		const campaign = await getLiveOrThrow(ctx, campaignId, 'Campaign');
		const pause = activeSendPause(campaign);
		if (!pause) throwInvalidState('Only a paused campaign can be resumed');
		if (pausedAt !== undefined && pausedAt !== pause.pausedAt) return { isResumed: false };

		const job = await readSendJob(ctx, campaignId);
		if (job?.holdExpiredAt !== undefined) {
			throwInvalidState('The campaign was paused for too long and its send has ended');
		}

		const now = Date.now();
		const stats =
			pause.reason === 'manual' ? null : await summarizeCampaignStats(ctx.db, campaignId);
		await ctx.db.patch(campaignId, {
			sendPause: undefined,
			...(stats
				? {
						sendResume: {
							resumedAt: now,
							sent: stats.statsSent,
							complained: stats.statsComplained,
							refused: stats.statsAddressRefused,
						},
					}
				: {}),
			updatedAt: now,
		});
		if (job?.unreached) await ctx.db.patch(job._id, { unreached: undefined });
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.send_resumed',
			resource: 'campaign',
			resourceId: campaignId,
			details: { reason: pause.reason, sent: pause.sent, count: pause.count },
		});

		// A held walk re-checks every few minutes; the person is waiting now. The
		// re-check already scheduled may overlap this hop, and the page commit lets
		// only one of the two write. A suspension still holds the walk, and its
		// deadline counts from when the hold began, so that hold stays as it is.
		if (
			job?.phase === 'resolving' &&
			job.holdStartedAt !== undefined &&
			(await readSendingHold(ctx.db)) === null
		) {
			await ctx.db.patch(job._id, {
				holdStartedAt: undefined,
				resumeAt: undefined,
				updatedAt: now,
			});
			await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
		}
		return { isResumed: true };
	},
});

/** What of a campaign has left, and what has not. */
export interface UnsentMail {
	/** Mail a receiving server or a relay has taken. */
	readonly sent: number;
	/** Mail Owlat's mail server has taken and not delivered yet: a pause does not reach it. */
	readonly atMailServer: number;
	readonly isAtMailServerFloor: boolean;
	/** Mail with a send row that no mail server has. */
	readonly queued: number;
	readonly isQueuedFloor: boolean;
}

// all-members: counts of the campaign's own sends, as on the report they stand on.
export const getUnsentMail = campaignsQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, { campaignId }): Promise<UnsentMail | null> => {
		if (!(await getLive(ctx, campaignId))) return null;
		const { statsSent } = await summarizeCampaignStats(ctx.db, campaignId);
		const queued = await ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_status_and_provider', (q) =>
				q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
			)
			.take(UNSENT_READ_LIMIT + 1);
		const atMailServer = await ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_status_and_provider', (q) =>
				q.eq('campaignId', campaignId).eq('status', 'queued').gt('providerMessageId', undefined)
			)
			.take(UNSENT_READ_LIMIT + 1);
		return {
			sent: statsSent,
			atMailServer: Math.min(atMailServer.length, UNSENT_READ_LIMIT),
			isAtMailServerFloor: atMailServer.length > UNSENT_READ_LIMIT,
			queued: Math.min(queued.length, UNSENT_READ_LIMIT),
			isQueuedFloor: queued.length > UNSENT_READ_LIMIT,
		};
	},
});
