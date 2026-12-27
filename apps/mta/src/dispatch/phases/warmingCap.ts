/**
 * Phase: per-IP warming cap, narrowed per mailbox provider and paced across
 * the UTC day.
 *
 * Three gates, in ascending order of strictness:
 *  1. the shipped per-IP daily cap (authoritative — unchanged, and still
 *     bypassed entirely by an attempt holding a live reservation);
 *  2. the per-(IP x mailbox provider) cap derived from it, so an IP that is
 *     trusted at Google can keep crawling at Microsoft;
 *  3. intraday pacing for bulk traffic, so a day's cap is spread across the day
 *     instead of being emptied in the first ten minutes.
 *
 * A message its IP has no room for leaves from another IP of the pool that has,
 * and waits in this queue when none does.
 *
 * An attempt that already holds a live warming reservation OWNS its slot of the
 * daily cap, and it is not paced: only mail that may leave through a relay holds
 * one, so nothing is gained by spreading it over the day. The reservation says
 * nothing about the mailbox provider's part of the cap, so gate 2 still applies.
 * A message over it goes back to routing, which reads the same counter and hands
 * the message to the relay.
 *
 * Graduated IPs report `allowed: true` with an `Infinity` cap and pass gates 2
 * and 3 untouched.
 */

import * as warming from '../../intelligence/warming.js';
import { capDeferDelayMs } from '../../intelligence/warmingCapWindow.js';
import { utcDateKey } from '../../intelligence/warmingKeys.js';
import { evaluateIntradayPacing, utcDayElapsedFraction } from '../../intelligence/warmingPacing.js';
import {
	providerCapVerdict,
	readWarmingCapGateInputs,
} from '../../intelligence/warmingProviderStore.js';
import { logger } from '../../monitoring/logger.js';
import { canHandBackToRouting } from '../../queue/routingReentryHandoff.js';
import { releaseRoutingReservations } from '../../queue/routingReservations.js';
import { isIpEligibilityLeaseValid, otherIpLeases } from '../../scaling/ipPool.js';
import { reachableFamiliesOf } from '../../smtp/mxAddresses.js';
import type { DispatchTerminal, Phase } from '../pipeline.js';
import { acquireDomainSlot } from './acquireSlot.js';
import type { CtxWithIp, CtxWithProviderPressure, PhaseDeps } from '../types.js';

/**
 * Deferral applied when a RESERVATION could not be refreshed.
 *
 * Deliberately still the shipped 300 s and NOT the next cap window: a
 * reservation is a short-lived promise of capacity the routing layer already
 * made, and it can become available again within the day (the holder finishes,
 * or the reservation's own TTL lapses). Only the two DAILY cap gates below —
 * whose verdict provably cannot change until the UTC day rolls over — defer to
 * the window.
 */
const RESERVATION_DEFER_DELAY_MS = 300_000;

type Hold = Extract<DispatchTerminal, { kind: 'defer' }>;
type LimitVerdict = { kind: 'continue'; ctx: CtxWithProviderPressure } | Hold;

/** The three daily limits of the IP the ctx names. */
async function checkDailyLimits(
	deps: PhaseDeps,
	ctx: CtxWithIp,
	now: number
): Promise<LimitVerdict> {
	const providerKey = ctx.destination.providerKey;
	const utcDate = utcDateKey(now);
	const ref = { ip: ctx.ip, provider: providerKey, utcDate };

	// Gate 1 and the inputs to gates 2/3 are independent reads, so they go out
	// together; the gate-2/3 inputs are only INTERPRETED once gate 1 has
	// yielded the authoritative daily cap.
	const [warmingCap, gateInputs] = await Promise.all([
		warming.checkCap(deps.redis, ctx.ip),
		readWarmingCapGateInputs(deps.redis, ref),
	]);
	if (!warmingCap.allowed) {
		logger.debug(
			{ ip: ctx.ip, sentToday: warmingCap.sentToday, dailyCap: warmingCap.dailyCap },
			'Warming cap reached — deferring'
		);
		// THE NEXT CAP WINDOW, not a blind five minutes: the daily budget almost
		// never changes before the UTC day rolls over, so re-asking every 300 s
		// buys nothing but Redis re-queue churn. `capDeferDelayMs` bounds that
		// wait, because "almost never" is not "never" — a schedule advance, a new
		// IP or the ramp's pace dial can widen the cap intraday, and a parked
		// backlog must not sit out capacity that already exists.
		return {
			kind: 'defer',
			delayMs: capDeferDelayMs(now),
			reason: `Warming cap reached for IP ${ctx.ip}`,
		};
	}

	const providerCap = providerCapVerdict(gateInputs, warmingCap.dailyCap);
	if (!providerCap.allowed) {
		logger.debug(
			{
				ip: ctx.ip,
				providerKey,
				sentToday: providerCap.sentToday,
				providerCap: providerCap.providerCap,
				capMultiplier: providerCap.capMultiplier,
			},
			'Per-provider warming cap reached — deferring'
		);
		return {
			kind: 'defer',
			delayMs: capDeferDelayMs(now),
			reason: `Warming cap reached for IP ${ctx.ip} at ${providerKey}`,
		};
	}

	// Pacing shapes the BULK pool against a BULK-only counter. Feeding it the
	// per-IP total would let transactional volume — which is exempt from
	// pacing and holds its own headroom — defer a small campaign.
	const pacing = evaluateIntradayPacing({
		dailyCap: warmingCap.dailyCap,
		bulkSentToday: ctx.pool === 'campaign' ? gateInputs.bulkSentToday : 0,
		dayElapsedFraction: utcDayElapsedFraction(now),
		pool: ctx.pool,
	});
	if (!pacing.allowed) {
		logger.debug(
			{ ip: ctx.ip, allowance: pacing.allowance, ceiling: pacing.ceiling },
			'Intraday pacing allowance reached — deferring'
		);
		return {
			kind: 'defer',
			delayMs: pacing.retryAfterMs,
			reason: `Intraday pacing allowance reached for IP ${ctx.ip}`,
		};
	}

	// Carried on the context so the pure outcome reducer can lengthen this
	// attempt's retry backoff without a Redis dependency of its own, and so
	// every warming record books into the day these gates just measured.
	return {
		kind: 'continue',
		ctx: { ...ctx, providerVolumePressure: gateInputs.volumePressure, utcDate },
	};
}

/**
 * The IP is over one of its daily limits: send from another IP of the pool that
 * has room, or hold the message.
 *
 * A governed message is held here too rather than handed back to routing.
 * Routing takes no warming slot for it, so it would answer with this MTA again
 * at once, and a wait that can last until tomorrow would use up the message's
 * few routing tries within seconds and fail it for good.
 */
async function moveOrHold(
	deps: PhaseDeps,
	ctx: CtxWithIp,
	held: Hold,
	now: number
): Promise<LimitVerdict | DispatchTerminal> {
	// Held behind an IP that can no longer send, a message would never reach the
	// check before SMTP that lets routing choose a relay instead.
	if (ctx.job.routingReentryToken && !(await isIpEligibilityLeaseValid(deps.redis, ctx))) {
		return {
			kind: 'routing_reentry',
			reentryReason: 'routing_lease_stale',
			reason: `Outbound IP ${ctx.ip} is no longer eligible`,
		};
	}

	let shortest = held;
	const others = ctx.dedicatedIp
		? []
		: await otherIpLeases(
				deps.redis,
				ctx.pool,
				deps.config.ipPools,
				ctx.ip,
				reachableFamiliesOf(ctx.destination.mx, {
					allowPrivate: deps.config.allowPrivateMxTargets === true,
				})
			);
	for (const lease of others) {
		const candidate = { ...ctx, ...lease };
		let verdict = await checkDailyLimits(deps, candidate, now);
		if (verdict.kind === 'continue') {
			// The slot this attempt holds is for the IP it leaves.
			const slot = await acquireDomainSlot(deps, candidate);
			if (!slot) return verdict;
			verdict = slot;
		}
		if (verdict.delayMs < shortest.delayMs) shortest = verdict;
	}

	// The breaker's few half-open probes go to mail that can leave now; the next
	// run reserves again.
	await releaseRoutingReservations(ctx.job, deps);
	return shortest;
}

/**
 * A message that holds a reservation has no room left on its IP. Only a message
 * that may overflow to a relay holds one, so routing has somewhere else to send
 * it. After its last routing try it waits here instead.
 */
async function backToRoutingOrWait(
	deps: PhaseDeps,
	ctx: CtxWithIp,
	reason: string,
	delayMs: number
): Promise<DispatchTerminal> {
	await releaseRoutingReservations(ctx.job, deps);
	return canHandBackToRouting(ctx.job)
		? { kind: 'routing_reentry', reentryReason: 'warming_capacity_changed', reason }
		: { kind: 'defer', delayMs, reason };
}

export const warmingCapPhase: Phase<CtxWithIp, CtxWithProviderPressure> = {
	name: 'warming_cap',
	async run(deps, ctx) {
		const providerKey = ctx.destination.providerKey;
		const now = Date.now();

		const reservation = ctx.job.routingLease?.warmingReservation;
		if (reservation?.ip === ctx.ip) {
			// Checked before the reservation is renewed, so a message that is over the
			// provider's part never takes a slot of the new day it cannot use.
			const [dailyCap, gateInputs] = await Promise.all([
				warming.getDailyCap(deps.redis, ctx.ip),
				readWarmingCapGateInputs(deps.redis, {
					ip: ctx.ip,
					provider: providerKey,
					utcDate: utcDateKey(now),
				}),
			]);
			if (!providerCapVerdict(gateInputs, dailyCap).allowed) {
				return backToRoutingOrWait(
					deps,
					ctx,
					`Warming cap reached for IP ${ctx.ip} at ${providerKey}`,
					capDeferDelayMs(now)
				);
			}
			const current = await warming.ensureWarmingReservation(deps.redis, reservation);
			if (!current.allowed) {
				return backToRoutingOrWait(
					deps,
					ctx,
					`Warming reservation unavailable for IP ${ctx.ip}`,
					RESERVATION_DEFER_DELAY_MS
				);
			}
			const routingLease = { ...ctx.job.routingLease! };
			if (current.reservation) {
				routingLease.warmingReservation = current.reservation;
			} else {
				// Graduated/uncapped IPs intentionally reserve no capacity. Drop
				// the obsolete reservation so delivery uses unreserved accounting.
				delete routingLease.warmingReservation;
			}
			return {
				kind: 'continue',
				ctx: {
					...ctx,
					job: { ...ctx.job, routingLease },
					providerVolumePressure: gateInputs.volumePressure,
					utcDate: utcDateKey(now),
				},
			};
		}

		const verdict = await checkDailyLimits(deps, ctx, now);
		return verdict.kind === 'continue' ? verdict : moveOrHold(deps, ctx, verdict, now);
	},
};
