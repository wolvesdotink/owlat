/**
 * The schedule-adjustment cascade of `evaluateDay`.
 *
 * `evaluateDay` owns the per-UTC-day idempotency guard and calls this once, after
 * the guard is armed.
 */

import type Redis from 'ioredis';
import { ADAPTIVE_WARMING_POLICY, getWarmingCapForDay } from '@owlat/shared/warming';
import type { MtaConfig } from '../config.js';
import type { WarmingState } from '../types.js';
import { logger } from '../monitoring/logger.js';
import { fireAndForget } from '../lib/fireAndForget.js';
import { notifyConvex } from '../webhooks/convexNotifier.js';

/** One completed UTC day's measured warming performance for an IP. */
export interface WarmingDayMeasurement {
	readonly state: WarmingState;
	/** The completed UTC day (YYYY-MM-DD) the rates were measured on. */
	readonly judgedDate: string;
	/** Accepted, refused and deferred attempts: the denominator of both rates. */
	readonly attempts: number;
	readonly bounceRate: number;
	readonly deferralRate: number;
	/** The cap enforced on the judged day (the last finite cap when graduated). */
	readonly enforcedCap: number;
	readonly usageRate: number;
}

/**
 * Which branch of the cascade fired. The caller needs this because ONLY an
 * advance is followed by the graduation check.
 */
export type WarmingScheduleAdjustment = 'halted' | 'decelerated' | 'held' | 'advanced';

/**
 * Apply exactly one schedule adjustment: step back (and halt, past the critical
 * thresholds), hold, accelerate, or the normal one-day advance.
 *
 * An ordinary slow-down lowers the cap once, by `capMultiplier`. The day it steps
 * back to only decides how long that cap is held: until the schedule publishes a
 * higher one.
 *
 * A halt also freezes the schedule: `plateau` keeps sending at the lowered cap,
 * and only `cleanDaysToResume` days below the step-back thresholds let it grow
 * again.
 */
export async function applyWarmingScheduleAdjustment(
	redis: Redis,
	ip: string,
	hashKey: string,
	config: MtaConfig,
	measurement: WarmingDayMeasurement
): Promise<WarmingScheduleAdjustment> {
	const { state, judgedDate, attempts, bounceRate, deferralRate, enforcedCap, usageRate } =
		measurement;
	const { deceleration, halt, graduation, minimumSampleAttempts } = ADAPTIVE_WARMING_POLICY;

	// The halt thresholds lie above these, so a critical day is always caught here.
	if (
		bounceRate > deceleration.bounceRateExclusiveMin ||
		deferralRate > deceleration.deferralRateExclusiveMin
	) {
		if (attempts < minimumSampleAttempts) {
			// Too few attempts to slow the schedule on, but no reason to raise the cap.
			await redis.hset(
				hashKey,
				'bounceRate',
				String(bounceRate),
				'deferralRate',
				String(deferralRate)
			);
			logger.warn(
				{ ip, judgedDate, attempts, bounceRate, deferralRate },
				'Warming held: rates are high, but the day is below the minimum sample'
			);
			return 'held';
		}

		const isCritical =
			bounceRate > halt.bounceRateExclusiveMin || deferralRate > halt.deferralRateExclusiveMin;
		// An ungraduated schedule day can run past the graduation day. Halving the
		// overrun could leave a bad IP one clean day away from no cap at all.
		const newDay = Math.max(
			1,
			Math.floor(
				Math.min(state.currentDay, graduation.minimumScheduleDay) *
					deceleration.scheduleDayMultiplier
			)
		);
		const reducedCap = Math.max(
			deceleration.minimumCap,
			Math.floor(enforcedCap * deceleration.capMultiplier)
		);
		const phase = isCritical ? 'plateau' : state.phase;
		// A halt cuts deeper than an ordinary slow-down: down to what the halved
		// schedule day publishes. `advancedCap` holds whatever is stored here, so an
		// ordinary slow-down keeps its 30% cut instead of falling to that day's cap.
		const newCap =
			phase === 'plateau' ? Math.min(reducedCap, getWarmingCapForDay(newDay)) : reducedCap;

		await redis.hset(
			hashKey,
			'currentDay',
			String(newDay),
			'dailyCap',
			String(newCap),
			'bounceRate',
			String(bounceRate),
			'deferralRate',
			String(deferralRate),
			'phase',
			phase,
			'haltCleanDays',
			'0'
		);

		if (!isCritical) {
			logger.warn({ ip, judgedDate, bounceRate, deferralRate, newCap }, 'Warming decelerated');
			return 'decelerated';
		}

		logger.error(
			{ ip, judgedDate, bounceRate, deferralRate, newCap },
			'Warming HALTED — critical thresholds exceeded'
		);
		await fireAndForget(
			notifyConvex(
				{
					event: 'ip.blocklisted',
					ip,
					severity: 'critical',
					message: `Warming halted: bounce rate ${(bounceRate * 100).toFixed(1)}%, deferral rate ${(deferralRate * 100).toFixed(1)}% on ${judgedDate}. The daily cap is now ${newCap} and cannot grow until ${halt.cleanDaysToResume} clean sending days have passed`,
					timestamp: Date.now(),
				},
				config,
				redis
			),
			logger,
			'warming_halt_notify'
		);
		return 'halted';
	}

	if (state.phase === 'plateau') {
		const haltCleanDays = state.haltCleanDays + 1;
		const isResuming = haltCleanDays >= halt.cleanDaysToResume;
		await redis.hset(
			hashKey,
			'phase',
			isResuming ? 'ramp' : 'plateau',
			'haltCleanDays',
			String(isResuming ? 0 : haltCleanDays),
			'bounceRate',
			String(bounceRate),
			'deferralRate',
			String(deferralRate)
		);
		logger.info({ ip, judgedDate, haltCleanDays, isResuming }, 'Warming halt: clean day');
		if (!isResuming) return 'held';
	}

	// ACCELERATE (all conditions must be met)
	if (
		bounceRate < ADAPTIVE_WARMING_POLICY.acceleration.bounceRateExclusiveMax &&
		deferralRate < ADAPTIVE_WARMING_POLICY.acceleration.deferralRateExclusiveMax &&
		usageRate >= ADAPTIVE_WARMING_POLICY.acceleration.usageRateMinimum
	) {
		// Multiplication alone floors day 1 back to day 1 forever. A qualifying
		// day must always make at least the normal one-day progress.
		const newDay = Math.min(
			Math.max(
				state.currentDay + 1,
				Math.floor(state.currentDay * ADAPTIVE_WARMING_POLICY.acceleration.scheduleDayMultiplier)
			),
			ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay + 1
		);
		const newCap = advancedCap(newDay, enforcedCap);

		await redis.hset(
			hashKey,
			'currentDay',
			String(newDay),
			'dailyCap',
			String(newCap),
			'bounceRate',
			String(bounceRate),
			'deferralRate',
			String(deferralRate)
		);

		logger.info({ ip, newDay, newCap }, 'Warming accelerated');
	} else {
		// NORMAL: advance by 1 day
		const newDay = state.currentDay + 1;
		const newCap = advancedCap(newDay, enforcedCap);

		await redis.hset(
			hashKey,
			'currentDay',
			String(newDay),
			'dailyCap',
			String(newCap),
			'bounceRate',
			String(bounceRate),
			'deferralRate',
			String(deferralRate)
		);
	}
	return 'advanced';
}

/**
 * The cap of an advanced schedule day. Never below the enforced one: after a
 * slow-down the schedule day lies behind the cap, and a clean day must not lower
 * it a second time. The day-30 position publishes Infinity, which is the
 * graduated state, so the enforced cap also stays there until the health gate
 * passes.
 */
function advancedCap(day: number, enforcedCap: number): number {
	const scheduledCap = getWarmingCapForDay(day);
	return Number.isFinite(scheduledCap) ? Math.max(scheduledCap, enforcedCap) : enforcedCap;
}

/**
 * Promote the IP to `graduated` once the schedule position and the health gate
 * both allow it.
 */
export async function applyWarmingGraduation(
	redis: Redis,
	ip: string,
	hashKey: string,
	config: MtaConfig,
	updatedState: WarmingState | null,
	bounceRate: number
): Promise<void> {
	if (
		updatedState &&
		updatedState.currentDay >= ADAPTIVE_WARMING_POLICY.graduation.minimumScheduleDay &&
		bounceRate < ADAPTIVE_WARMING_POLICY.graduation.bounceRateExclusiveMax &&
		updatedState.phase !== 'plateau'
	) {
		await redis.hset(hashKey, 'phase', 'graduated', 'dailyCap', String(Infinity));
		logger.info({ ip, actualDays: updatedState.currentDay }, 'IP GRADUATED — warming complete');

		await fireAndForget(
			notifyConvex(
				{
					event: 'ip.warming_complete',
					ip,
					severity: 'info',
					message: `IP ${ip} warming complete after ${updatedState.currentDay} days`,
					timestamp: Date.now(),
				},
				config,
				redis
			),
			logger,
			'warming_complete_notify'
		);
	}
}
