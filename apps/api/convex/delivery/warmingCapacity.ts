/**
 * Warming capacity projection — how much campaign volume the deployment can
 * send per day, projected forward from the cached MTA warming state.
 *
 * This is a WARMING concern, not a campaign one: the campaign pre-flight gate
 * (`campaigns/capacityPreflight.ts`) and the advisory send estimate
 * (`analytics/reputationQueries.ts`) both consume it, so it lives beside the
 * rest of the delivery domain rather than inside either caller.
 *
 * Two rules govern everything here:
 *
 *  - NEVER report zero for something we could not measure.
 *    Missing state, stale state, no active IP campaign mail could leave from,
 *    or an effectively unbounded (graduated) pool all answer `null` —
 *    "capacity unknown" — and every caller maps that onto "allow the send".
 *  - STATE THE BOUND HONESTLY. The projection is the PUBLISHED BASE
 *    SCHEDULE walked at ONE schedule day per calendar day, never below the cap
 *    the MTA enforces now, summed over the IPs campaign mail leaves from
 *    (`campaignIps`). That is not an upper bound in general, and this file
 *    does not claim one. The error runs in BOTH directions, and each direction
 *    is deliberate:
 *
 *      · OPTIMISTIC — it assumes that all an IP may send of campaign mail is
 *        available to THIS campaign. Other campaigns and automations share those
 *        IPs, and so does transactional mail beyond the part kept for it, so a
 *        busy deployment really has less. This is the direction that matters
 *        for the gate: it is what keeps the refusal conservative. A campaign
 *        the projection says cannot finish will not finish.
 *      · CONSERVATIVE UNDER ACCELERATION — the shipped MTA evaluator may
 *        advance the schedule day faster than the calendar, by
 *        `ADAPTIVE_WARMING_POLICY.acceleration.scheduleDayMultiplier` (1.5,
 *        `apps/mta/src/intelligence/warming.ts`), on any day that qualifies. A
 *        healthy, accelerating pool therefore ends up with MORE capacity than
 *        projected, and the gate can hand back a multi-day schedule for a
 *        campaign that would in fact have finished inside the horizon.
 *
 *    Acceleration is deliberately NOT modelled: it is conditional on future
 *    health signals, so projecting it would inflate capacity on exactly the
 *    days a pool stops qualifying — an error in the UNSOUND direction, where
 *    the gate lets through a campaign whose tail then expires. Over-scheduling
 *    a send is a visible, correctable inconvenience; a silently expired tail is
 *    not.
 *
 *    A HALTED IP (`plateau`) is held at its current schedule day for as long as
 *    the MTA needs clean days to end the halt. Projecting growth through a halt
 *    is that same unsound direction.
 *
 *    The array ENDS at the last day it can bound — schedule day 30 lifts the
 *    cap entirely — so callers must treat a short array as "unknown beyond
 *    here", never as "zero beyond here".
 */

import { campaignSendingIps } from '@owlat/shared/campaignIpPool';
import { normalizeIpAddress } from '@owlat/shared/ipAddress';
import {
	ADAPTIVE_WARMING_POLICY,
	bulkDailyCeiling,
	getWarmingCapForDay,
} from '@owlat/shared/warming';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import { DAY_MS } from '../lib/constants';
import { narrowedProviderShares, type ProviderShares } from './providerShares';

type Ctx = MutationCtx | QueryCtx;

/** One entry of `warmingState.ips` — the per-IP warming row the MTA syncs. */
export type WarmingIp = Doc<'warmingState'>['ips'][number];

/** How many days of capacity the projection covers. */
const CAPACITY_PROJECTION_DAYS = 30;

/**
 * Warming state older than this is not trustworthy enough to refuse a send on.
 * The sync runs every five minutes, so a day of silence means the pipe is
 * broken — and a broken measurement pipe must never block sending.
 */
const WARMING_STATE_MAX_AGE_MS = 1 * DAY_MS;

export interface WarmingCapacityOptions {
	/** Current wall-clock time (ms since epoch); staleness is judged against it. */
	now: number;
	/**
	 * The instant the send actually starts (a scheduled fire time, or `now` for
	 * an immediate send). Defaults to `now`. Index 0 of the returned array is
	 * the capacity available on this instant's UTC day: the remainder of today
	 * when it IS today, or a whole projected day when it is in the future — a
	 * send scheduled three days out must be judged against the cap it will have
	 * THEN, not against today's. Anchoring a future send at `now` is strictly
	 * pessimistic under a monotonically growing warming schedule and would
	 * refuse campaigns that provably fit.
	 */
	startsAt?: number;
	/**
	 * The `warmingState` singleton, when the caller already holds it. Omit and
	 * it is read here.
	 *
	 * This exists so a caller that reads the singleton for its own purposes does
	 * not pay for it twice inside one execution — and, more importantly, so the
	 * two reads cannot observe different rows. `undefined` means "not supplied,
	 * read it"; `null` means "the caller looked and there is no row", which
	 * answers `null` (capacity unknown) exactly as the internal read would.
	 */
	warmingState?: Doc<'warmingState'> | null | undefined;
	/**
	 * Count only the part of each daily cap that the MTA lets campaign mail use
	 * (`bulkDailyCeiling`). The campaign planners set it. The ramp controller must
	 * not: it keeps a reserve for transactional mail of its own, and would count
	 * the same part twice.
	 */
	isForCampaignMail?: boolean;
}

/**
 * A projection of sendable campaign volume: `byDay[k]` and TODAY'S remainder,
 * both over the SAME IP population.
 *
 * When `startsAt` is today, `remainingToday === byDay[0]`. When it is in the
 * future, `byDay[0]` is a whole projected day and `remainingToday` is still
 * today's actual remainder — different questions, both answered honestly.
 */
export interface WarmingCapacityProjection {
	remainingToday: number;
	byDay: number[];
	/** What the whole of today had room for before anything was sent. */
	fullToday: number;
	/** The mailbox providers that take only part of each day. Absent for none. */
	providerShares?: ProviderShares;
}

/**
 * The warming rows of the IPs campaign mail leaves from, by the MTA's own rule
 * (`campaignSendingIps`): the active campaign-pool IPs, or the active
 * transactional-pool IPs it borrows when none is active. Pool membership comes
 * from the synced `pools` lists when the MTA reports them, because a row's own
 * `pool` names only the first pool of an address that serves both; older rows
 * fall back to that label.
 */
function campaignIps(warmingState: Doc<'warmingState'>): {
	rows: WarmingIp[];
	isBorrowed: boolean;
} {
	const key = (ip: string) => normalizeIpAddress(ip) ?? ip;
	const rows = new Map(warmingState.ips.map((row) => [key(row.ip), row]));
	const pools = warmingState.pools
		? {
				campaign: warmingState.pools.campaign.map(key),
				transactional: warmingState.pools.transactional.map(key),
			}
		: {
				campaign: warmingState.ips
					.filter((row) => row.pool === 'campaign')
					.map((row) => key(row.ip)),
				transactional: warmingState.ips
					.filter((row) => row.pool === 'transactional')
					.map((row) => key(row.ip)),
			};
	const { ips, isBorrowed } = campaignSendingIps(pools, (ip) => rows.get(ip)?.active === true);
	return { rows: [...new Set(ips)].flatMap((ip) => rows.get(ip) ?? []), isBorrowed };
}

/**
 * Sum of per-IP headroom, floored per IP so one over-sent IP cannot eat another's.
 *
 * `daysSinceSync` counts the UTC midnights since the row was synced. The MTA's
 * `sentToday` restarts at midnight and the row follows up to one sync later, so
 * a row from an earlier day says nothing about today's count: read as today's,
 * a cap spent yesterday would leave a multi-day send no capacity at the very
 * instant it resumes, on every day. Its `dailyCap` is that earlier day's as
 * well, so today's whole cap is projected from it (`projectedCap`).
 *
 * The MTA checks campaign mail against two limits: all mail of the IP against its
 * cap, and campaign mail alone against its part of the cap (`dayOf`).
 */
function sumRemainingToday(
	campaignIps: readonly WarmingIp[],
	daysSinceSync: number,
	dayOf: (cap: number) => number
): number {
	let remainingToday = 0;
	for (const ip of campaignIps) {
		const syncedCap = Number.isFinite(ip.dailyCap) ? ip.dailyCap : 0;
		if (daysSinceSync > 0) {
			const cap = projectedCap(ip, daysSinceSync);
			// Only the MTA's health check lifts the cap of an IP that reaches day 30.
			remainingToday += dayOf(Number.isFinite(cap) ? cap : syncedCap);
			continue;
		}
		const sentToday = Number.isFinite(ip.sentToday) ? ip.sentToday : 0;
		const bulkSentToday = ip.bulkSentToday ?? 0;
		remainingToday += Math.max(
			0,
			Math.min(syncedCap - sentToday, dayOf(syncedCap) - bulkSentToday)
		);
	}
	return remainingToday;
}

/** The same IPs' caps of today, whole: what `sumRemainingToday` starts a day from. */
function sumCapToday(
	campaignIps: readonly WarmingIp[],
	daysSinceSync: number,
	dayOf: (cap: number) => number
): number {
	return campaignIps.reduce((sum, ip) => {
		const syncedCap = Number.isFinite(ip.dailyCap) ? ip.dailyCap : 0;
		const cap = daysSinceSync > 0 ? projectedCap(ip, daysSinceSync) : syncedCap;
		return sum + dayOf(Number.isFinite(cap) ? cap : syncedCap);
	}, 0);
}

/**
 * The whole cap of a day the row was not synced on, `Infinity` from schedule day
 * 30. After a slow-down the synced cap lies above the one its schedule day
 * publishes, and the MTA holds it until the schedule catches up.
 */
function projectedCap(ip: WarmingIp, daysAhead: number): number {
	const syncedCap = Number.isFinite(ip.dailyCap) ? ip.dailyCap : 0;
	return Math.max(syncedCap, getWarmingCapForDay(projectedScheduleDay(ip, daysAhead)));
}

/**
 * The schedule day an IP can have reached `daysAhead` days after its row was
 * synced. The last of the clean days a halt needs is also the day the schedule
 * moves again, so a halted IP loses one day less than that. The synced row does
 * not say how many it has already had: assume none.
 */
function projectedScheduleDay(ip: WarmingIp, daysAhead: number): number {
	const frozenDays =
		ip.phase === 'plateau' ? ADAPTIVE_WARMING_POLICY.halt.cleanDaysToResume - 1 : 0;
	return Math.floor(ip.currentDay) + Math.max(0, daysAhead - frozenDays);
}

/**
 * The IPs campaign mail leaves from, when every one of them is still held to a
 * warming cap; `null` when none is, or when the row is too old to say so.
 */
export function warmingCampaignIps(
	warmingState: Doc<'warmingState'>,
	now: number
): WarmingIp[] | null {
	// Stale state: the MTA sync has stopped. Unknown, not zero.
	if (
		!Number.isFinite(warmingState.syncedAt) ||
		now - warmingState.syncedAt > WARMING_STATE_MAX_AGE_MS
	) {
		return null;
	}

	const { rows: sendingIps, isBorrowed } = campaignIps(warmingState);
	if (sendingIps.length === 0) return null;
	// Graduated deployments have no warming cap at all — nothing to bind against.
	// The overall phase is rolled up from the CAMPAIGN pool's rows only, so it
	// says nothing about borrowed transactional IPs: a deployment with no
	// campaign IP reports `graduated` while those are still warming. Borrowed IPs
	// are judged by their own phases below.
	if (!isBorrowed && warmingState.phase === 'graduated') return null;
	// Any graduated campaign IP ⇒ effectively unbounded capacity (see above).
	if (sendingIps.some((ip) => ip.phase === 'graduated')) return null;

	// One unplaceable IP makes the whole population unprojectable (see above).
	if (sendingIps.some((ip) => !Number.isFinite(ip.currentDay))) return null;
	return sendingIps;
}

/**
 * Project sendable campaign volume per day. Returns `null` whenever capacity
 * is UNKNOWN or effectively unbounded.
 *
 * ONE population throughout: the IPs campaign mail leaves from
 * (`campaignIps`), every one of them placeable on the warming schedule. Index 0 (today's remainder) is summed
 * per-IP over that SAME list rather than taken from `warmingState.totalDailyCap`
 * / `totalSentToday` — those roll up every campaign-pool IP regardless of
 * `active` (`packages/mta-protocol/src/ipReputation.ts` has no `active` test), so a
 * deactivated campaign IP would inflate index 0 alone and the two halves of one
 * array would count different IPs. If any IP in the population cannot be placed
 * on the schedule (a non-finite `currentDay`), the projection would silently
 * drop it for k>0 while index 0 still counted it: unknown, not partial.
 *
 * A graduated campaign IP has no warming ceiling at all — it is counted in
 * `totalDailyCap` at `GRADUATED_DISPLAY_CAP`, a display sentinel, not a real
 * limit. One graduated IP therefore makes the whole projection unbounded, so
 * we answer `null` rather than pretend to a number. This matters: the overall
 * `warmingState.phase` is only `'graduated'` when NO campaign IP is ramping or
 * plateauing, so a deployment of three graduated IPs plus one freshly added
 * day-1 IP reports phase `'ramp'` and would otherwise be projected as if only
 * the day-1 IP existed — a false blocker for campaigns the graduated IPs could
 * deliver instantly.
 *
 * `remainingToday` is returned alongside the projection because the advisory
 * campaign send estimate (`analytics/reputationQueries.ts`) used to take it from
 * `warmingState.totalDailyCap - totalSentToday` instead — a roll-up over EVERY
 * campaign-pool IP regardless of `active`. A deactivated high-cap IP therefore
 * made the advisory readout say "fits today" about a campaign the binding gate
 * refused as a five-day schedule. One population, one number, both callers.
 */
export async function loadWarmingCapacity(
	ctx: Ctx,
	options: WarmingCapacityOptions
): Promise<WarmingCapacityProjection | null> {
	const warmingState =
		options.warmingState !== undefined
			? options.warmingState
			: await ctx.db.query('warmingState').first();
	if (!warmingState) return null;

	const sendingIps = warmingCampaignIps(warmingState, options.now);
	if (sendingIps === null) return null;

	// Whole UTC days between now and the anchor. Clock skew (an anchor in the
	// past, a non-finite anchor) collapses to 0 — i.e. "starts today".
	const startsAt = options.startsAt ?? options.now;
	const anchorDayOffset =
		Number.isFinite(startsAt) && Number.isFinite(options.now)
			? Math.max(0, Math.floor(startsAt / DAY_MS) - Math.floor(options.now / DAY_MS))
			: 0;

	// Today's remainder over the SAME population index k>0 projects.
	const daysSinceSync = Math.max(
		0,
		Math.floor(options.now / DAY_MS) - Math.floor(warmingState.syncedAt / DAY_MS)
	);
	const dayOf = options.isForCampaignMail ? bulkDailyCeiling : (cap: number) => cap;
	const remainingToday = sumRemainingToday(sendingIps, daysSinceSync, dayOf);

	const fullToday = sumCapToday(sendingIps, daysSinceSync, dayOf);

	const byDay: number[] = [];
	// Only today's slice is partially consumed; every later day is whole.
	if (anchorDayOffset === 0) byDay.push(remainingToday);
	for (
		let day = Math.max(1, anchorDayOffset);
		day < CAPACITY_PROJECTION_DAYS + anchorDayOffset;
		day += 1
	) {
		let projected = 0;
		let unbounded = false;
		for (const ip of sendingIps) {
			const cap = dayOf(projectedCap(ip, daysSinceSync + day));
			if (!Number.isFinite(cap)) {
				unbounded = true;
				break;
			}
			projected += cap;
		}
		// Schedule day 30 is `Infinity`: the MTA stops throttling there. That is
		// UNBOUNDED capacity, not `GRADUATED_DISPLAY_CAP` — clamping it would turn
		// the projection into a LOWER bound and let the gate refuse a campaign that
		// actually fits. Stop at the last day we can bound instead, and never push
		// `Infinity` into the array (the planner's `sanitizeCount` maps it to 0,
		// which reads as "no capacity" — the exact inversion of the truth).
		if (unbounded) break;
		byDay.push(projected);
	}
	if (byDay.length === 0) return null;
	const providerShares = narrowedProviderShares(sendingIps, dayOf);
	return { remainingToday, byDay, fullToday, ...(providerShares ? { providerShares } : {}) };
}
