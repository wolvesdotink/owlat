/**
 * Campaign send hold (module): what the walker does, and what the campaign
 * shows, while the deployment's sending is suspended or banned, or while the
 * campaign is paused, by itself (`pauseGuard.ts`) or by a person (`sendPause.ts`).
 *
 * Abuse status was read only when a campaign started, so a multi-day plan kept
 * sending its remaining days after a suspension. The walker now asks before
 * every page (`campaigns/send.ts:resolveCampaignPage`) and the worker asks again
 * before every marketing envelope leaves (`delivery/marketingDispatchGate.ts`).
 * Both hold rather than fail, so a lift or a resume continues the send without a
 * manual re-send. The decision is `pageDecision.ts:decideWalkHold`; this module
 * loads and writes around it.
 */

import { v } from 'convex/values';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { internalQuery, type QueryCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { DAY_MS } from '../lib/constants';
import { getLive } from '../lib/softDelete';
import { loadProfileSummary } from '../lib/userProfiles';
import { readSendingHold, type SendingHold } from '../workspaces/abuseGate';
import { campaignsQuery } from './_helpers';
import { decideHopStart, decideWalkHold } from './pageDecision';
import { readRelayWaits, type RelayWait } from '../delivery/relayWaits';
import { activeSendPause, hasQueuedMail, startUnreachedCount } from './pauseGuard';
import { readSendJob } from './sendJob';
import { summarizeCampaignStats } from './statShards';
import {
	cancelledRest,
	readCancelledQueue,
	readMailAtServer,
	type CancelledQueue,
} from './unsentMail';

type SendPause = NonNullable<Doc<'campaigns'>['sendPause']>;
type WalkHold = SendingHold | SendPause;

/** What holds this campaign's walk right now: the deployment's hold, or its own pause. */
async function readWalkHold(
	ctx: QueryCtx,
	campaign: Doc<'campaigns'> | null
): Promise<WalkHold | null> {
	return (await readSendingHold(ctx.db)) ?? activeSendPause(campaign);
}

/** The hop's cheap pre-check: is this campaign's mail held right now? */
export const getSendHold = internalQuery({
	// Optional: a hop of the previous release still running during the deploy
	// names no campaign. Required after release N+1.
	args: { campaignId: v.optional(v.id('campaigns')) },
	handler: async (ctx, { campaignId }): Promise<WalkHold | null> =>
		await readWalkHold(ctx, campaignId === undefined ? null : await ctx.db.get(campaignId)),
});

/** What `holdSendWalk` did, mapped onto the hop's result by the action. */
type WalkHoldOutcome = 'held' | 'expired' | 'resumed' | 'stale';

/**
 * Hold the walk, or end it once the hold has outlasted the delivery deadline.
 *
 * Authoritative: the hop decided from reads that may have moved, so this
 * re-reads the job and the status. A lift that landed meanwhile schedules the
 * next hop now. The hold writes `resumeAt`, so the stuck-walk watchdog leaves
 * the row alone, and only the hop that owns the pending re-check schedules the
 * next one: a second chain (a re-drive overlapping it) finds a re-check already
 * pending and stops, so a long hold cannot multiply its hops.
 */
export const holdSendWalk = internalMutation({
	args: {
		campaignId: v.id('campaigns'),
		/** The job the hop read. */
		read: v.object({ startedAt: v.number(), cursor: v.string() }),
	},
	handler: async (ctx, { campaignId, read }): Promise<WalkHoldOutcome> => {
		const start = decideHopStart(await readSendJob(ctx, campaignId), await ctx.db.get(campaignId));
		if (start.kind === 'stop') return 'stale';
		const { job, campaign } = start;
		if (job.startedAt !== read.startedAt || job.cursor !== read.cursor) return 'stale';

		const now = Date.now();
		const decision = decideWalkHold({ job, hold: await readWalkHold(ctx, campaign), now });
		if (decision.kind === 'walk') {
			await ctx.scheduler.runAfter(0, internal.campaigns.send.resolveCampaignPage, { campaignId });
			return 'resumed';
		}
		if (decision.kind === 'expire') {
			await ctx.db.patch(job._id, {
				phase: 'done',
				holdExpiredAt: now,
				resumeAt: undefined,
				updatedAt: now,
			});
			return 'expired';
		}
		// A pause that landed while the send was being prepared had no job to count for.
		if (activeSendPause(campaign)) await startUnreachedCount(ctx, campaignId);
		if (job.resumeAt !== undefined && job.resumeAt > now) return 'held';
		await ctx.db.patch(job._id, {
			holdStartedAt: decision.holdStartedAt,
			resumeAt: decision.resumeAt,
			// Out of the watchdog's stale range until the re-check, as a park is.
			updatedAt: decision.resumeAt,
		});
		await ctx.scheduler.runAt(decision.resumeAt, internal.campaigns.send.resolveCampaignPage, {
			campaignId,
		});
		return 'held';
	},
});

/**
 * The campaign's hold as the report shows it:
 *   - `held`: the campaign is sending and marketing mail is held because the
 *     deployment is suspended or banned. `since` is when the walk was first
 *     held, absent when only already-enqueued mail is waiting in the worker.
 *   - `paused`: the campaign paused itself on its own numbers, or a person paused
 *     it (`reason: 'manual'`), and waits for a person to resume it. A suspension
 *     in force at the same time is shown first, because a resume would not send
 *     anything then.
 *   - `cancelled`: a person cancelled the rest. Shown before everything else, and
 *     kept once the campaign is `sent`.
 *   - `stopped`: the hold outlasted the delivery deadline and the walk ended;
 *     recipients it had not reached were not mailed. Or (`audience`) the topic
 *     or segment it is sent to was lost, with the same result.
 *   - `waiting`: nobody holds the campaign, but some of its mail waits for a
 *     relay that is at its limit or not answering, and goes out by itself
 *     (`readCampaignRelayWait`).
 */
export type CampaignSendHold =
	| { kind: 'held'; status: SendingHold['status']; since?: number; holdDays: number }
	| (Omit<SendPause, 'pausedBy'> & { kind: 'paused'; holdDays: number })
	| { kind: 'cancelled'; cancelledAt: number; notSent: { count: number; isComplete: boolean } }
	| { kind: 'stopped'; cause: 'suspended' | 'paused' | 'audience'; at: number; holdDays: number }
	| (RelayWait & { kind: 'waiting' });

/** How long a hold lasts before held mail is given up, in whole days, for the copy. */
const HOLD_DAYS = Math.round(GOVERNED_MTA_MAX_MESSAGE_AGE_MS / DAY_MS);

export function campaignSendHold(input: {
	readonly campaign: Pick<
		Doc<'campaigns'>,
		'status' | 'sendPause' | 'sendCancel' | 'statsCancelled'
	>;
	readonly job: Pick<
		Doc<'campaignSendJobs'>,
		'holdStartedAt' | 'holdExpiredAt' | 'audienceLostAt' | 'unreached'
	> | null;
	readonly hold: SendingHold | null;
	/** See `cancelledRest`; only a cancelled campaign needs it. */
	readonly queue?: CancelledQueue;
}): CampaignSendHold | null {
	const { campaign, job } = input;
	const notSent = cancelledRest(campaign, job?.unreached, input.queue);
	if (campaign.sendCancel && notSent) {
		return { kind: 'cancelled', cancelledAt: campaign.sendCancel.cancelledAt, notSent };
	}
	if (job?.holdExpiredAt !== undefined) {
		return {
			kind: 'stopped',
			cause: campaign.sendPause ? 'paused' : 'suspended',
			at: job.holdExpiredAt,
			holdDays: HOLD_DAYS,
		};
	}
	// Behind a hold in force: that one can be lifted, and queued mail waits on it.
	const lost: CampaignSendHold | null =
		job?.audienceLostAt === undefined
			? null
			: { kind: 'stopped', cause: 'audience', at: job.audienceLostAt, holdDays: HOLD_DAYS };
	if (campaign.status !== 'sending') return lost;
	if (input.hold === null) {
		const pause = activeSendPause(campaign);
		if (!pause) return lost;
		const { reason, pausedAt, sent, count } = pause;
		return { kind: 'paused', reason, pausedAt, sent, count, holdDays: HOLD_DAYS };
	}
	return {
		kind: 'held',
		status: input.hold.status,
		...(job?.holdStartedAt !== undefined ? { since: job.holdStartedAt } : {}),
		holdDays: HOLD_DAYS,
	};
}

/**
 * The relay a sending campaign's queued mail waits for, or `null`. The wait is
 * recorded for all campaign mail together, so it is this campaign's only while
 * it has mail no transport has taken, and never older than the campaign.
 */
export async function readCampaignRelayWait(
	ctx: QueryCtx,
	campaign: Doc<'campaigns'>
): Promise<Extract<CampaignSendHold, { kind: 'waiting' }> | null> {
	if (campaign.status !== 'sending') return null;
	const [wait] = await readRelayWaits(ctx.db, 'campaign', Date.now());
	if (!wait || !(await hasQueuedMail(ctx, campaign._id))) return null;
	return {
		kind: 'waiting',
		...wait,
		since: Math.max(wait.since, campaign.sentAt ?? wait.since),
	};
}

/** What the report adds to a pause: who set it, and whom it keeps waiting. */
interface PauseDetail {
	/** The person who paused it, by name or email address; `null` when their profile is gone or it paused itself. */
	pausedByName?: string | null;
	/** Recipients without a send yet (`unreachedCount.ts`); absent before the count starts. */
	unreached?: { count: number; isComplete: boolean };
}

/** What the report adds to a cancel: who did it, and how many of whom got the mail. */
interface CancelDetail {
	cancelledByName?: string | null;
	sent?: number;
	/** What the mail server still has and sends (`unsentMail.ts`). */
	atMailServer?: number;
	isAtMailServerFloor?: boolean;
	/**
	 * Everyone it was for: sent, failed, still with a mail server, or never reached.
	 * Absent while one of these is not fully counted.
	 */
	audienceSize?: number;
}

async function loadCancelDetail(
	ctx: QueryCtx,
	campaign: Doc<'campaigns'>,
	notSent: { count: number; isComplete: boolean },
	cancelledBy: string
): Promise<CancelDetail> {
	const inTransit = await readMailAtServer(ctx, campaign._id);
	const sent = campaign.statsSent ?? 0;
	return {
		cancelledByName: await loadPersonName(ctx, cancelledBy),
		sent,
		...inTransit,
		...(inTransit.isAtMailServerFloor || !notSent.isComplete
			? {}
			: {
					audienceSize: sent + (campaign.statsFailed ?? 0) + inTransit.atMailServer + notSent.count,
				}),
	};
}

/** A profile can have no name, and then its email address says who it was. */
async function loadPersonName(ctx: QueryCtx, authUserId: string): Promise<string | null> {
	const { name, email } = await loadProfileSummary(ctx, authUserId);
	return name?.trim() || email;
}

// all-members: the hold notice on the campaign report, the same member-visible
// surface as the send plan line beside it (see sendPlanQueries.ts).
export const getCampaignSendHold = campaignsQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args): Promise<(CampaignSendHold & PauseDetail & CancelDetail) | null> => {
		const stored = await getLive(ctx, args.campaignId);
		if (!stored) return null;
		// The counters on the campaign trail their shards by minutes, too long for
		// someone who has just cancelled it.
		const campaign = stored.sendCancel
			? { ...stored, ...(await summarizeCampaignStats(ctx.db, args.campaignId)) }
			: stored;
		const job = await readSendJob(ctx, args.campaignId);
		const hold = campaignSendHold({
			campaign,
			job,
			hold: await readSendingHold(ctx.db),
			...(stored.sendCancel ? { queue: await readCancelledQueue(ctx, args.campaignId) } : {}),
		});
		if (hold?.kind === 'cancelled' && campaign.sendCancel) {
			const { cancelledBy } = campaign.sendCancel;
			return {
				...hold,
				...(await loadCancelDetail(ctx, campaign, hold.notSent, cancelledBy)),
			};
		}
		if (hold === null) return await readCampaignRelayWait(ctx, campaign);
		if (hold.kind !== 'paused') return hold;
		const pausedBy = campaign.sendPause?.pausedBy;
		return {
			...hold,
			...(pausedBy === undefined ? {} : { pausedByName: await loadPersonName(ctx, pausedBy) }),
			...(job?.unreached
				? { unreached: { count: job.unreached.count, isComplete: job.unreached.isComplete } }
				: {}),
		};
	},
});
