/**
 * THE MULTI-DAY SEND PLAN'S READS — the ctx-bound half.
 *
 * The pure planner is `multiDaySendPlan.ts`; this module only LOADS what it
 * needs (the warming projection, and — once per walk — a bounded audience count
 * for the progress line's denominator) and exposes the operator-facing progress
 * state.
 *
 * IT NEVER BLOCKS ANYTHING. A missing warming projection, a stale one, a
 * graduated deployment with no cap at all: every one of them answers "no day
 * budget", and the walker then sends exactly as the shipped single-day walker
 * always has. Capacity we could not measure has never been grounds to withhold
 * mail.
 */

import { v } from 'convex/values';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type QueryCtx } from '../_generated/server';
import { campaignsQuery } from './_helpers';
import { loadPacedWarmingCapacity } from '../delivery/pacedWarmingCapacity';
import type { WarmingCapacityProjection } from '../delivery/warmingCapacity';
import { audienceValidator } from './audience';
import { countAudience } from './audienceCandidates';
import { totalPlannableCapacity } from './capacityPlan';
import { campaignSendPlanProgress, type CampaignSendPlanProgress } from './sendPlanProgress';
import { getLive } from '../lib/softDelete';

/**
 * Documents the plan's audience count may read. Deliberately SMALLER than the
 * pre-flight gate's budget: this count is advisory — it is the denominator of a
 * progress line, never a refusal — so it may not compete with the send hop's own
 * reads. A count that stops early yields a LOWER bound, which the copy says out
 * loud rather than rounding into a promise.
 */
const PLAN_AUDIENCE_DOCUMENT_BUDGET = 3_000;

/**
 * Waiting sends one hop may read to size what earlier days left behind. More
 * than this are waiting only on a deployment whose cap is far larger, where the
 * count then takes less off the day's slice than it could.
 */
const CARRIED_OVER_READ_LIMIT = 4_000;

/** Walks in flight the campaign list reads its day-of-N from. */
const LISTED_PLAN_LIMIT = 50;

interface SendPlanCapacity {
	readonly capacityByDay: number[];
	/**
	 * The audience size, or `null` when it was not counted on this hop.
	 * `isPlannedTotalLowerBound` says WHICH OF TWO THINGS the number is: an
	 * audience size, or the floor under one. The distinction is
	 * load-bearing — a lower bound may lengthen the plan, may never shorten it,
	 * and may never be read as "the audience is finished".
	 */
	readonly plannedTotal: number | null;
	readonly isPlannedTotalLowerBound: boolean;
	/**
	 * Did the count ACTUALLY RUN on this hop, whatever verdict it reached?
	 *
	 * Distinct from `plannedTotal !== null` because one reading — an over-count
	 * truncated by suppression — is counted and yet UNUSABLE, and without this
	 * flag the walk could not tell "not counted yet" from "counted, and the answer
	 * was no answer". It would then re-run a 3 000-document count on EVERY
	 * remaining hop of the walk, which for a large audience is tens of thousands
	 * of wasted document reads on the send path. The count is attempted ONCE per
	 * walk, exactly as this module's own doc claims.
	 */
	readonly isPlannedTotalCounted: boolean;
	/** Waiting mail that takes part of today's slice (`countCarriedOverFor`). */
	readonly carriedOver?: number;
}

export const getSendPlanCapacity = internalQuery({
	args: {
		audience: audienceValidator,
		/** Skip the audience count once the walk already has a denominator. */
		countAudienceSize: v.boolean(),
		/** The campaign whose waiting mail to count, on the first hop of a new day. */
		countCarriedOverFor: v.optional(v.id('campaigns')),
		/** The hop's clock, so the capacity is of the day the hop plans. */
		now: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<SendPlanCapacity> => {
		const now = args.now ?? Date.now();
		// THE PACED PROJECTION, from the ONE place that derives it
		// (`delivery/pacedWarmingCapacity.ts`). The binding pre-flight and the
		// operator-facing send estimate read the SAME function, so none of the three
		// can quote a day count off a schedule, an IP population or a pace dial the
		// others do not have — the disagreement this repo already paid for once
		// (`analytics/reputationQueries.ts`).
		//
		// THE PROJECTION IS SHARED; THE POPULATION METERED AGAINST IT IS NOT.
		// The pre-flight scales the audience by the own arm's share of the campaign
		// stream (`lib/sendProviders/warmingCapGate.ts`), because only own-MTA volume
		// meets the warming cap; this day budget and the send estimate meter the
		// WHOLE audience. Under `adaptive_mix` the two answers therefore separate: on
		// a stream ramped to a 5% own-arm share, 600 recipients are 30 messages to
		// the gate ("fits today") and 600 here ("about 5 days").
		//
		// THIS ONE IS AUTHORITATIVE, because this is the ACTUATOR — the walker really
		// does pace all 600 through the day budget, and the estimate quotes what the
		// walker will do. The gate answers a strictly narrower question (can the own
		// MTA's cap strand this campaign) and its scaling only ever ALLOWS more, so
		// the gap costs an over-long plan, never an expired tail. The gap is in the
		// VERDICT alone: a gate REFUSAL hands back the plan built the way this one is,
		// over the WHOLE audience (`campaigns/capacityPreflight.ts` —
		// `quotedRefusalSchedule`), so no screen ever quotes an own-arm message count
		// as a recipient schedule. Closing the verdict gap too means
		// metering own-arm volume HERE: the budget becomes `capacityToday / peak`
		// recipients and the length is planned over `peak x remaining` — the PEAK,
		// the only bound that cannot let a day's slice exceed the cap whatever the
		// audience's per-cell composition turns out to be. That is a change to the
		// send path's pacing rather than to the gate's measurement, and it is not
		// made here; `preflightBinding.test.ts` pins both answers as they stand.
		//
		// NO PROJECTION IS NOT A ZERO PROJECTION. An empty array is the planner's
		// "unknown capacity" reading and imposes no budget at all.
		const projection = await loadPacedWarmingCapacity(ctx, { now });
		// Every walk in flight fills its slice at the same midnight, so each one takes
		// its share of the day: a whole day's cap each would queue mail faster than
		// it can go out, until the oldest reaches its delivery deadline.
		const walks = projection === null ? 1 : await countActiveWalks(ctx);
		const capacityByDay = (projection?.byDay ?? []).map((cap) => Math.ceil(cap / walks));
		const carried =
			projection === null || args.countCarriedOverFor === undefined
				? {}
				: {
						carriedOver: await countWaitingSends(ctx, args.countCarriedOverFor, {
							projection,
							walks,
							now,
						}),
					};
		if (projection === null || !args.countAudienceSize) {
			return {
				capacityByDay,
				...carried,
				plannedTotal: null,
				isPlannedTotalLowerBound: false,
				isPlannedTotalCounted: false,
			};
		}
		const counted = await countAudience(ctx, args.audience, {
			ceiling: totalPlannableCapacity(projection.byDay) + 1,
			documentBudget: PLAN_AUDIENCE_DOCUMENT_BUDGET,
		});
		// `suppression_truncated` is an OVER-count: it bounds the audience in
		// NEITHER direction, so it licenses nothing at all and is discarded rather
		// than quoted as a floor (see `AudienceCountCompleteness`). The other two
		// partial readings are honest lower bounds and are kept as such.
		//
		// IT IS STILL A COUNT THAT RAN. Re-running it every hop would not turn it
		// usable — the audience has not changed — so the verdict is recorded and the
		// walk stops paying for it.
		if (counted.completeness === 'suppression_truncated') {
			return {
				capacityByDay,
				...carried,
				plannedTotal: null,
				isPlannedTotalLowerBound: false,
				isPlannedTotalCounted: true,
			};
		}
		return {
			capacityByDay,
			...carried,
			plannedTotal: counted.eligible,
			isPlannedTotalLowerBound: counted.completeness !== 'exact',
			isPlannedTotalCounted: true,
		};
	},
});

/** Campaigns whose audience is still being queued; one that is held takes no share. */
async function countActiveWalks(ctx: QueryCtx): Promise<number> {
	const jobs = await ctx.db
		.query('campaignSendJobs')
		.withIndex('by_phase_updatedAt', (q) => q.eq('phase', 'resolving'))
		.order('desc')
		.take(LISTED_PLAN_LIMIT);
	const campaigns = await Promise.all(
		jobs.filter((job) => job.holdStartedAt === undefined).map((job) => ctx.db.get(job.campaignId))
	);
	// A cancelled campaign leaves its job behind as it was.
	return Math.max(1, campaigns.filter((campaign) => campaign?.status === 'sending').length);
}

/**
 * Mail that already has a claim on this walk's part of today: its own sends that
 * no transport has reported on yet, or its share of every campaign's, whichever
 * is more. A send past its delivery deadline can no longer go out, so a row that
 * lost its completion takes no capacity.
 */
async function countWaitingSends(
	ctx: QueryCtx,
	campaignId: Id<'campaigns'>,
	today: {
		readonly projection: WarmingCapacityProjection;
		readonly walks: number;
		readonly now: number;
	}
): Promise<number> {
	const limit = Math.min(CARRIED_OVER_READ_LIMIT, today.projection.byDay[0] ?? 0);
	const [own, all] = await Promise.all([
		ctx.db
			.query('emailSends')
			.withIndex('by_campaign_and_status', (q) =>
				q.eq('campaignId', campaignId).eq('status', 'queued')
			)
			.take(limit),
		ctx.db
			.query('emailSends')
			.withIndex('by_status_first_attempt', (q) =>
				q.eq('status', 'queued').gt('firstAttemptAt', today.now - GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
			)
			.take(limit),
	]);
	return Math.max(own.length, Math.ceil(all.length / today.walks));
}

/**
 * THE PROGRESS LINE — "Sending over 4 days · day 1 of 4 · 5 000 of 20 000".
 *
 * Present from the moment the send starts, and NEVER an error state: a
 * multi-day send is a normal, visible state for a warming deployment. A
 * campaign with no walk IN FLIGHT answers `null`, which the UI renders as
 * nothing at all rather than as a problem — and that is why the phase is
 * checked at all: `campaignSendJobs` rows outlive the walk, and the report page
 * is mostly read for campaigns that finished sending days ago. A present-tense
 * sentence about a finished send is worse than no sentence.
 */
// all-members: campaign send progress — the same member-visible surface as the
// campaign report it renders on (see campaigns/analytics.ts).
export const getCampaignSendPlan = campaignsQuery({
	args: { campaignId: v.id('campaigns') },
	handler: async (ctx, args): Promise<CampaignSendPlanProgress | null> => {
		if (!(await getLive(ctx, args.campaignId))) return null;
		const job = await ctx.db
			.query('campaignSendJobs')
			.withIndex('by_campaign', (q) => q.eq('campaignId', args.campaignId))
			.first();
		if (!job || job.phase !== 'resolving') return null;
		return progressOf(job);
	},
});

/**
 * The same progress for every multi-day send in flight, for the campaign list.
 * Newest first, so walks parked for the next cap window (their `updatedAt` is
 * the resume instant) are inside the limit before same-day ones.
 */
// all-members: the campaign list shows these beside the statuses every member sees.
export const listCampaignSendPlans = campaignsQuery({
	args: {},
	handler: async (ctx) => {
		const jobs = await ctx.db
			.query('campaignSendJobs')
			.withIndex('by_phase_updatedAt', (q) => q.eq('phase', 'resolving'))
			.order('desc')
			.take(LISTED_PLAN_LIMIT);
		const plans: Array<CampaignSendPlanProgress & { campaignId: Id<'campaigns'> }> = [];
		for (const job of jobs) {
			const progress = progressOf(job);
			if (!progress.isMultiDay || !(await getLive(ctx, job.campaignId))) continue;
			plans.push({ campaignId: job.campaignId, ...progress });
		}
		return plans;
	},
});

function progressOf(job: Doc<'campaignSendJobs'>): CampaignSendPlanProgress {
	return campaignSendPlanProgress({
		plan: {
			planDayKey: job.planDayKey,
			enqueuedToday: job.enqueuedToday,
			planDayIndex: job.planDayIndex,
			planTotalDays: job.planTotalDays,
			isPlanTruncated: job.isPlanTruncated,
			plannedTotal: job.plannedTotal,
			isPlannedTotalLowerBound: job.isPlannedTotalLowerBound,
		},
		enqueuedCount: job.enqueuedCount,
	});
}
