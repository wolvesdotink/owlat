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
	return {
		sent: statsSent,
		...(await readMailAtServer(ctx, campaignId)),
		...(await readQueuedCount(ctx, campaignId)),
	};
}

export async function readMailAtServer(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<Pick<UnsentMail, 'atMailServer' | 'isAtMailServerFloor'>> {
	const atMailServer = await mailAtServer(ctx, campaignId).take(UNSENT_READ_LIMIT + 1);
	return {
		atMailServer: Math.min(atMailServer.length, UNSENT_READ_LIMIT),
		isAtMailServerFloor: atMailServer.length > UNSENT_READ_LIMIT,
	};
}

/** Whether Owlat's mail server still has mail of this campaign. */
export async function hasMailAtServer(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<boolean> {
	return (await mailAtServer(ctx, campaignId).first()) !== null;
}

function mailAtServer(ctx: QueryCtx, campaignId: Id<'campaigns'>) {
	return ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status_and_provider', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued').gt('providerMessageId', undefined)
		);
}

async function readQueuedCount(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<Pick<UnsentMail, 'queued' | 'isQueuedFloor'>> {
	const queued = await readShortQueue(ctx, campaignId);
	if (queued !== null) return { queued: queued.length, isQueuedFloor: false };
	const counted = (await readSendJob(ctx, campaignId))?.unreached?.queued;
	return {
		queued: Math.max(UNSENT_READ_LIMIT, counted?.count ?? 0),
		isQueuedFloor: counted?.isComplete !== true,
	};
}

/** The queued sends no mail server has, or `null` when they are too many to read. */
async function readShortQueue(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<Doc<'emailSends'>[] | null> {
	const queued = await ctx.db
		.query('emailSends')
		.withIndex('by_campaign_and_status_and_provider', (q) =>
			q.eq('campaignId', campaignId).eq('status', 'queued').eq('providerMessageId', undefined)
		)
		.take(UNSENT_READ_LIMIT + 1);
	return queued.length <= UNSENT_READ_LIMIT ? queued : null;
}

/** What a cancelled campaign's queue still holds, as far as it is certain not to leave. */
export interface CancelledQueue {
	readonly count: number;
	/** Too long to read, or with mail a relay may have taken without answering. */
	readonly isFloor: boolean;
}

export async function readCancelledQueue(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>
): Promise<CancelledQueue> {
	const queued = await readShortQueue(ctx, campaignId);
	if (queued === null) return { count: 0, isFloor: true };
	const untried = queued.filter((send) => send.firstAttemptAt === undefined).length;
	return { count: untried, isFloor: untried < queued.length };
}

/**
 * The people a cancelled campaign did not reach, or `null` when nobody cancelled
 * it. A floor until its audience is counted and its queue is settled: a person
 * whose mail may still arrive is not among them. Without `queue` the queue
 * counts as unsettled until the campaign is `sent`.
 */
export function cancelledRest(
	campaign: Pick<Doc<'campaigns'>, 'status' | 'sendCancel' | 'statsCancelled'>,
	unreached: Doc<'campaignSendJobs'>['unreached'],
	queue: CancelledQueue = { count: 0, isFloor: true }
): { count: number; isComplete: boolean } | null {
	const { sendCancel } = campaign;
	if (!sendCancel) return null;
	const left = campaign.status === 'sent' ? { count: 0, isFloor: false } : queue;
	return {
		count:
			(sendCancel.unreached ?? unreached?.count ?? 0) + (campaign.statsCancelled ?? 0) + left.count,
		isComplete: sendCancel.unreached !== undefined && !left.isFloor,
	};
}
