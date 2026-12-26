/**
 * What of a campaign has left and what has not, and for a cancelled one whom it
 * did not reach. Not a Convex function module: the campaign report's queries
 * (`sendPause.ts`, `sendHold.ts`) and the public API read through it.
 */

import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { readSendJob } from './sendJob';
import { summarizeCampaignStats } from './statShards';

/** Queued sends read to say how many wait; a larger queue is counted page by page. */
const UNSENT_READ_LIMIT = 2_000;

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

export async function readUnsentMail(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<UnsentMail> {
	const { statsSent } = await summarizeCampaignStats(ctx.db, campaignId);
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
		...(await readQueuedCount(ctx, campaignId)),
	};
}

async function readQueuedCount(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<Pick<UnsentMail, 'queued' | 'isQueuedFloor'>> {
	const queued = await readShortQueue(ctx, campaignId);
	if (queued !== null) return { queued, isQueuedFloor: false };
	const counted = (await readSendJob(ctx, campaignId))?.unreached?.queued;
	return {
		queued: Math.max(UNSENT_READ_LIMIT, counted?.count ?? 0),
		isQueuedFloor: counted?.isComplete !== true,
	};
}

/** How many sends no mail server has, or `null` when they are too many to read. */
export async function readShortQueue(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<number | null> {
	const queued = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status_and_provider', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
		)
		.take(UNSENT_READ_LIMIT + 1);
	return queued.length <= UNSENT_READ_LIMIT ? queued.length : null;
}

/**
 * The people a cancelled campaign did not reach, or `null` when nobody cancelled
 * it. A floor until its audience and its queue are counted.
 *
 * The queue is withdrawn in batches. `queueLeft` is what is still in it, for a
 * caller that read it (`readShortQueue`). Without it, what the pause counted in
 * the queue stands in for the part still to come, so the number does not climb
 * from nothing after the person was shown it.
 */
export function cancelledRest(
	campaign: Pick<Doc<'campaigns'>, 'status' | 'sendCancel' | 'statsCancelled'>,
	unreached: Doc<'campaignSendJobs'>['unreached'],
	queueLeft: number | null = null
): { count: number; isComplete: boolean } | null {
	const { sendCancel } = campaign;
	if (!sendCancel) return null;
	const withdrawn = campaign.statsCancelled ?? 0;
	const left = campaign.status === 'sent' ? 0 : queueLeft;
	const counted = unreached?.queued;
	return {
		count:
			(sendCancel.unreached ?? unreached?.count ?? 0) +
			(left === null ? Math.max(withdrawn, counted?.count ?? 0) : withdrawn + left),
		isComplete:
			sendCancel.unreached !== undefined && (left !== null || counted?.isComplete === true),
	};
}
