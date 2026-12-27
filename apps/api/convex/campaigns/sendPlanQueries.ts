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
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared/routingReentry';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { Doc, Id } from '../_generated/dataModel';
import { internalQuery, type QueryCtx } from '../_generated/server';
import { campaignsQuery } from './_helpers';
import { audienceValidator } from './audience';
import { countAudience } from './audienceCandidates';
import { totalPlannableCapacity } from './capacityPlan';
import { domainOf } from './providerRoom';
import { loadCampaignDayCapacity } from './dayCapacity';
import { campaignSendPlanProgress, type CampaignSendPlanProgress } from './sendPlanProgress';
import type { ProviderShares } from '../delivery/providerShares';
import { resolveDestinationProvider } from '../lib/sendProviders/destinationProvider';
import { getLive } from '../lib/softDelete';
import { loadCampaignOverflowRelay, loadCampaignRelays } from '../lib/sendProviders/campaignRelays';

/**
 * Documents the plan's audience count may read. Deliberately SMALLER than the
 * pre-flight gate's budget: this count is advisory — it is the denominator of a
 * progress line, never a refusal — so it may not compete with the send hop's own
 * reads. A count that stops early yields a LOWER bound, which the copy says out
 * loud rather than rounding into a promise.
 */
const PLAN_AUDIENCE_DOCUMENT_BUDGET = 3_000;

/** Send rows one page of the count reads at most. */
const WAITING_PAGE_SIZE = 4_000;

/** Walks in flight the campaign list reads its day-of-N from. */
const LISTED_PLAN_LIMIT = 50;

interface SendPlanCapacity {
	readonly capacityByDay: number[];
	/** What relays still take today, for all walks together. Set when they limit the day. */
	readonly relayRoomToday?: number;
	/** One walk's part of the whole of today, before anything was sent. Set with the above. */
	readonly fullToday?: number;
	/** The mailbox providers that take only part of the day. Absent for none. */
	readonly providerShares?: ProviderShares;
	/** Walks in flight that `capacityByDay` is shared between. */
	readonly walks: number;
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
}

export const getSendPlanCapacity = internalQuery({
	args: {
		audience: audienceValidator,
		/** Skip the audience count once the walk already has a denominator. */
		countAudienceSize: v.boolean(),
		/** The hop's clock, so the capacity is of the day the hop plans. */
		now: v.optional(v.number()),
		/** The campaign's From address: whether the fallback may carry it. */
		fromEmail: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<SendPlanCapacity> => {
		const now = args.now ?? Date.now();
		// THE DAY'S CAPACITY, from the ONE place that derives it (`dayCapacity.ts`):
		// the paced warm-up projection the binding pre-flight reads as well, or the
		// limits of the relays that carry campaigns. The readiness line and the send
		// estimate read the same, so none of them can quote a day count the walker
		// does not keep to.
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
		const projection = await loadCampaignDayCapacity(ctx, { now, fromEmail: args.fromEmail });
		// Every walk in flight fills its slice at the same midnight, so each one takes
		// its share of the day: a whole day's cap each would queue mail faster than
		// it can go out, until the oldest reaches its delivery deadline.
		const walks = projection === null ? 1 : await countActiveWalks(ctx);
		const capacityByDay = (projection?.byDay ?? []).map((cap) => Math.ceil(cap / walks));
		const day = {
			capacityByDay,
			walks,
			// Both kinds of room fall with this walk's own accepted mail.
			...(projection !== null && projection.limitedBy !== 'warmup'
				? {
						relayRoomToday: projection.remainingToday,
						fullToday: Math.ceil(projection.fullToday / walks),
					}
				: {}),
			...(projection?.providerShares ? { providerShares: projection.providerShares } : {}),
		};
		// The count stops at what can be planned at all. With no room on any day it
		// would stop at once, and the walk would keep that number for good.
		const plannable = projection === null ? 0 : totalPlannableCapacity(projection.byDay);
		if (plannable === 0 || !args.countAudienceSize) {
			return {
				...day,
				plannedTotal: null,
				isPlannedTotalLowerBound: false,
				isPlannedTotalCounted: false,
			};
		}
		const counted = await countAudience(ctx, args.audience, {
			ceiling: plannable + 1,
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
				...day,
				plannedTotal: null,
				isPlannedTotalLowerBound: false,
				isPlannedTotalCounted: true,
			};
		}
		return {
			...day,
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

/** The relays whose limits the day depends on: those that carry campaigns, or the fallback. */
export const listCampaignRelays = internalQuery({
	args: { now: v.number(), fromEmail: v.optional(v.string()) },
	handler: async (ctx, args): Promise<string[]> => {
		const relays = await loadCampaignRelays(ctx, args);
		if (relays !== null) return relays;
		const fallback = await loadCampaignOverflowRelay(ctx, args);
		return fallback === null ? [] : [fallback];
	},
});

export interface WaitingPage {
	readonly count: number;
	readonly nextCursor: string | null;
	/** Empty unless the caller asked for it. */
	readonly domains: ReadonlyArray<{ readonly domain: string; readonly count: number }>;
}

/**
 * One page of waiting mail, of a campaign or of all of them. Of all of them only
 * mail that can still go out: a send past its delivery deadline cannot, so a row
 * that lost its completion takes no capacity.
 */
export const countWaitingPage = internalQuery({
	args: {
		campaignId: v.optional(v.id('campaigns')),
		cursor: v.union(v.string(), v.null()),
		limit: v.number(),
		now: v.number(),
		/** Also count per recipient domain. */
		isByDomain: v.optional(v.boolean()),
	},
	handler: async (ctx, { campaignId, cursor, limit, now, isByDomain }): Promise<WaitingPage> => {
		const sends = ctx.db.query('emailSends');
		const waiting =
			campaignId === undefined
				? sends.withIndex('by_status_first_attempt', (q) =>
						q.eq('status', 'queued').gt('firstAttemptAt', now - GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
					)
				: sends.withIndex('by_campaign_and_status', (q) =>
						q.eq('campaignId', campaignId).eq('status', 'queued')
					);
		const page = await waiting.paginate({
			cursor,
			numItems: Math.min(WAITING_PAGE_SIZE, limit),
		});
		const domains = new Map<string, number>();
		if (isByDomain) {
			for (const { contactEmail } of page.page) {
				const domain = domainOf(contactEmail);
				domains.set(domain, (domains.get(domain) ?? 0) + 1);
			}
		}
		return {
			count: page.page.length,
			nextCursor: page.isDone ? null : page.continueCursor,
			domains: [...domains].map(([domain, count]) => ({ domain, count })),
		};
	},
});

/** The mailbox provider of each domain, one point read each. In the order asked. */
export const classifyDomains = internalQuery({
	args: { organizationId: v.string(), domains: v.array(v.string()), now: v.number() },
	handler: async (ctx, { organizationId, domains, now }): Promise<DestinationProviderKey[]> =>
		await Promise.all(
			domains.map((domain) => resolveDestinationProvider(ctx, organizationId, domain, now))
		),
});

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
		heldBack: job.heldBack,
	});
}
