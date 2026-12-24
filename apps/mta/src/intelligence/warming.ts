/**
 * [6] Adaptive IP Warming Schedule
 *
 * Manages per-IP daily send caps that automatically adjust based on
 * actual deliverability signals. Instead of a static warming table,
 * this system accelerates on clean delivery and decelerates on
 * bounces/deferrals.
 */

import type Redis from 'ioredis';
import { BASE_WARMING_SCHEDULE } from '../config.js';
import { LAST_FINITE_WARMING_CAP } from '@owlat/shared/warming';
import type { MtaConfig } from '../config.js';
import type { WarmingPhase, WarmingState } from '../types.js';
import { logger } from '../monitoring/logger.js';
import type { DurableEffectIdentity } from '../lib/effectCheckpoint.js';
import {
	recordDailyWarmingOutcomeOnce,
	recordUnreservedWarmingSendOnce,
} from './warmingOutcomeStore.js';
import { sanitizeCount } from './warmingProviderPolicy.js';
import { evaluateProviderWarmingDay } from './warmingProviderStore.js';
import {
	applyWarmingGraduation,
	applyWarmingScheduleAdjustment,
} from './warmingScheduleAdjustment.js';
import {
	CHECK_WARMING_CAP_ROLLOVER_LUA,
	GET_NORMALIZED_WARMING_STATE_LUA,
	NORMALIZE_NON_GRADUATED_WARMING_CAP_LUA,
	RECORD_RESERVED_WARMING_SEND_LUA,
	RESERVE_WARMING_SLOT_LUA,
	WARMING_RESERVATION_TTL_MS,
} from './warmingScripts.js';
import {
	MS_PER_UTC_DAY,
	utcDateKey,
	WARMING_DAILY_STATS_TTL_SECONDS,
	warmingDailyStatsKey,
	warmingReservationReceiptKey,
	warmingReservationsKey,
	warmingStateKey,
} from './warmingKeys.js';
import {
	decodeCanonicalPositiveSafeInteger,
	decodeNormalizedDailyCap,
} from './warmingStateCodec.js';

export interface WarmingReservation {
	ip: string;
	messageId: string;
	utcDate: string;
	expiresAt: number;
}

/** Atomically reserve one authoritative per-IP warming slot for a message. */
export async function reserveWarmingSlot(
	redis: Redis,
	ip: string,
	messageId: string,
	now = Date.now()
): Promise<{
	allowed: boolean;
	sentToday: number;
	dailyCap: number;
	reserved: number;
	reservation?: WarmingReservation;
}> {
	const today = utcDateKey(now);
	const expiresAt = now + WARMING_RESERVATION_TTL_MS;
	const result = (await redis.eval(
		RESERVE_WARMING_SLOT_LUA,
		2,
		warmingStateKey(ip),
		warmingReservationsKey(ip, today),
		today,
		now,
		expiresAt,
		messageId
	)) as Array<number | string>;
	const allowed = Number(result[0]) === 1;
	// An IP that is not warming (or has graduated) is uncapped and reserves
	// nothing. Handing back a reservation object anyway would make `recordSend`
	// take the reserved branch, find no member to consume, and silently drop the
	// send from both `sentToday` and the daily stats.
	const uncapped = Number(result[2] ?? 0) === -1;
	return {
		allowed,
		sentToday: Number(result[1] ?? 0),
		dailyCap: uncapped ? Infinity : Number(result[2] ?? 0),
		reserved: Number(result[3] ?? 0),
		...(allowed && !uncapped ? { reservation: { ip, messageId, utcDate: today, expiresAt } } : {}),
	};
}

async function isWarmingReservationValid(
	redis: Redis,
	reservation: WarmingReservation,
	now = Date.now()
): Promise<boolean> {
	if (reservation.expiresAt < now) return false;
	const today = reservation.utcDate;
	return (
		(await redis.zscore(warmingReservationsKey(reservation.ip, today), reservation.messageId)) !==
		null
	);
}

export async function releaseWarmingSlot(
	redis: Redis,
	reservation: WarmingReservation
): Promise<void> {
	await redis.zrem(
		warmingReservationsKey(reservation.ip, reservation.utcDate),
		reservation.messageId
	);
}

/** Revalidate a queued reservation against the actual UTC delivery day. */
export async function ensureWarmingReservation(
	redis: Redis,
	reservation: WarmingReservation,
	now = Date.now()
): Promise<{ allowed: boolean; reservation?: WarmingReservation }> {
	const today = utcDateKey(now);
	if (reservation.utcDate === today && (await isWarmingReservationValid(redis, reservation, now))) {
		return { allowed: true, reservation };
	}
	await releaseWarmingSlot(redis, reservation);
	const renewed = await reserveWarmingSlot(redis, reservation.ip, reservation.messageId, now);
	return renewed.allowed ? { allowed: true, reservation: renewed.reservation } : { allowed: false };
}

/**
 * Get the daily send cap for an IP based on its warming schedule
 * Returns Infinity if the IP has graduated (warming complete)
 */
export async function getDailyCap(redis: Redis, ip: string): Promise<number> {
	return normalizeNonGraduatedWarmingCap(redis, ip);
}

async function normalizeNonGraduatedWarmingCap(redis: Redis, ip: string): Promise<number> {
	const capRaw = await redis.eval(NORMALIZE_NON_GRADUATED_WARMING_CAP_LUA, 1, warmingStateKey(ip));
	return decodeNormalizedDailyCap(capRaw);
}

/**
 * Check if an IP has capacity to send (hasn't exceeded daily cap)
 */
export async function checkCap(
	redis: Redis,
	ip: string
): Promise<{
	allowed: boolean;
	sentToday: number;
	dailyCap: number;
}> {
	const today = utcDateKey();

	// Atomic day-rollover reset: read the stored reset date, the cap, and
	// (re)set the counter inside one Lua script so two concurrent workers at a
	// rolled-over date can't both observe the stale date and double-reset.
	const result = (await redis.eval(
		CHECK_WARMING_CAP_ROLLOVER_LUA,
		1,
		warmingStateKey(ip),
		today
	)) as [string, string];
	const sentToday = Number(result[0] ?? 0);
	const dailyCap = decodeNormalizedDailyCap(result[1]);

	return {
		allowed: sentToday < dailyCap,
		sentToday,
		dailyCap,
	};
}

/**
 * Record a successful send for warming tracking.
 *
 * `utcDate` is the ATTEMPT's day, defaulting to the caller's clock. It keys the
 * DAILY STATS hash only — the input to `evaluateDay`'s bounce and deferral
 * rates, which must count an attempt in the day that admitted it however long
 * after the fact the effect lands. The `sentToday` counter on the state hash is
 * one rolling slot rolled by the cap gate, so it stays on the apply clock:
 * writing a finished day into it would zero the live day's cap consumption.
 */
export async function recordSend(
	redis: Redis,
	ip: string,
	reservation?: WarmingReservation,
	idempotencyIdentity?: DurableEffectIdentity,
	utcDate: string = utcDateKey()
): Promise<void> {
	const hashKey = warmingStateKey(ip);
	const statsKey = warmingDailyStatsKey(ip, utcDate);
	if (reservation) {
		const recorded = Number(
			await redis.eval(
				RECORD_RESERVED_WARMING_SEND_LUA,
				4,
				hashKey,
				warmingReservationsKey(ip, reservation.utcDate),
				statsKey,
				warmingReservationReceiptKey(ip, reservation.messageId),
				reservation.messageId
			)
		);
		// -1: the reservation was not in today's set (already consumed by an
		// earlier replay, released, or rolled past its UTC day). The send is not
		// counted, which is correct for a replay but is a real accounting gap
		// otherwise — surface it rather than discarding it silently.
		if (recorded === -1) {
			logger.warn(
				{ ip, messageId: reservation.messageId, utcDate: reservation.utcDate },
				'Warming send had no live reservation to consume — not counted'
			);
		}
		return;
	}
	if (idempotencyIdentity) {
		await recordUnreservedWarmingSendOnce(redis, ip, utcDate, idempotencyIdentity);
		return;
	}

	await redis.hincrby(hashKey, 'sentToday', 1);
	await redis.hincrby(statsKey, 'sent', 1);
	await redis.expire(statsKey, WARMING_DAILY_STATS_TTL_SECONDS);
}

/**
 * Record a bounce during warming. `utcDate` is the attempt's day — see
 * `recordSend`; only the daily stats hash is keyed by it.
 */
export async function recordBounce(
	redis: Redis,
	ip: string,
	idempotencyIdentity?: DurableEffectIdentity,
	utcDate: string = utcDateKey()
): Promise<void> {
	if (idempotencyIdentity) {
		await recordDailyWarmingOutcomeOnce(redis, ip, utcDate, 'bounced', idempotencyIdentity);
		return;
	}
	await recordDailyWarmingOutcome(redis, ip, utcDate, 'bounced');
}

/**
 * Record a deferral during warming. `utcDate` is the attempt's day — see
 * `recordSend`; only the daily stats hash is keyed by it.
 */
export async function recordDeferral(
	redis: Redis,
	ip: string,
	idempotencyIdentity?: DurableEffectIdentity,
	utcDate: string = utcDateKey()
): Promise<void> {
	if (idempotencyIdentity) {
		await recordDailyWarmingOutcomeOnce(redis, ip, utcDate, 'deferred', idempotencyIdentity);
		return;
	}
	await recordDailyWarmingOutcome(redis, ip, utcDate, 'deferred');
}

/**
 * The non-idempotent daily-outcome write, in one place.
 *
 * Both callers used to `HINCRBY` and stop there. The daily stats hash is keyed
 * by UTC day, so a day whose first write came through one of them was created
 * with no expiry and stayed in Redis forever — one key per IP per day, on a
 * Redis that refuses writes at `--maxmemory`. The idempotent twins in
 * `warmingOutcomeStore` always expired it; these did not.
 */
async function recordDailyWarmingOutcome(
	redis: Redis,
	ip: string,
	utcDate: string,
	field: 'bounced' | 'deferred'
): Promise<void> {
	const statsKey = warmingDailyStatsKey(ip, utcDate);
	const pipeline = redis.pipeline();
	pipeline.hincrby(statsKey, field, 1);
	pipeline.expire(statsKey, WARMING_DAILY_STATS_TTL_SECONDS);
	await pipeline.exec();
}

/**
 * Initialize warming for an IP (call when starting to use a new IP)
 */
export async function initializeWarming(redis: Redis, ip: string): Promise<void> {
	const hashKey = warmingStateKey(ip);
	const today = utcDateKey();

	const existing = await redis.hget(hashKey, 'startedAt');
	if (existing) return; // Already initialized

	const firstEntry = BASE_WARMING_SCHEDULE[0]!;

	await redis.hset(
		hashKey,
		'startedAt',
		String(Date.now()),
		'currentDay',
		'1',
		'dailyCap',
		String(firstEntry.cap),
		'sentToday',
		'0',
		'sentTodayReset',
		today,
		'lastEvaluatedDate',
		'',
		'bounceRate',
		'0',
		'deferralRate',
		'0',
		'phase',
		'ramp'
	);

	logger.info({ ip, dailyCap: firstEntry.cap }, 'IP warming initialized');
}

/**
 * Judge the completed previous UTC day and adjust the warming schedule once.
 * The leader's cron calls this hourly; the first tick of a UTC day does the work.
 *
 * The window is YESTERDAY because the running day is only a sample of itself: an
 * hour after midnight a clean start hides a day of refusals, and one greylisted
 * message reads as a deferral rate past the halt threshold.
 */
export async function evaluateDay(redis: Redis, ip: string, config: MtaConfig): Promise<void> {
	const state = await getWarmingState(redis, ip);
	if (!state || state.phase === 'graduated') return;

	const now = Date.now();
	const today = utcDateKey(now);

	// At most one adjustment per UTC day, however often the cron ticks: a clean IP
	// would otherwise walk the whole 30-day schedule in 30 ticks.
	if (state.lastEvaluatedDate === today) return;

	const hashKey = warmingStateKey(ip);
	const judgedDate = utcDateKey(now - MS_PER_UTC_DAY);
	const dailyStats = await redis.hgetall(warmingDailyStatsKey(ip, judgedDate));

	const sent = sanitizeCount(dailyStats['sent']);
	const bounced = sanitizeCount(dailyStats['bounced']);
	const deferred = sanitizeCount(dailyStats['deferred']);
	// `sent` counts accepted mail only, so the rates need every attempt as their
	// denominator: a day of nothing but refusals has no accepted mail at all.
	const attempts = sent + bounced + deferred;

	if (attempts === 0) return; // An idle day neither advances the schedule nor ends a halt.

	const enforcedCap = Number.isFinite(state.dailyCap) ? state.dailyCap : LAST_FINITE_WARMING_CAP;

	// Mark the day evaluated up front: every branch below performs exactly one
	// schedule adjustment, after which the hourly cron must not re-advance today.
	await redis.hset(hashKey, 'lastEvaluatedDate', today);

	const bounceRate = bounced / attempts;
	const adjustment = await applyWarmingScheduleAdjustment(redis, ip, hashKey, config, {
		state,
		judgedDate,
		attempts,
		bounceRate,
		deferralRate: deferred / attempts,
		enforcedCap,
		// The stored cap only moves in this function, so what it holds before the
		// adjustment is the cap the judged day ended under.
		usageRate: sent / enforcedCap,
	});
	// Only an advance can reach the graduation gate.
	if (adjustment === 'advanced') {
		await applyWarmingGraduation(
			redis,
			ip,
			hashKey,
			config,
			await getWarmingState(redis, ip),
			bounceRate
		);
	}

	// Re-shape the per-(IP x mailbox provider) caps for the same completed day,
	// under the same guard. This narrows or widens a provider's share of the
	// per-IP cap; it never changes the per-IP schedule applied above.
	//
	// It runs LAST and it CANNOT FAIL THE CALLER. The guard is armed before the
	// cascade, so anything that throws between arming it and completing that
	// cascade would cost this IP its entire UTC day of schedule progress,
	// including the critical HALT branch, with no retry. The provider dimension
	// therefore runs after the authoritative schedule is durable, and its failure
	// is logged and swallowed.
	await evaluateProviderWarmingDay(redis, ip, judgedDate).catch((err: unknown) => {
		logger.warn({ err, ip }, 'Per-provider warming evaluation failed');
	});
}

/**
 * Get the current warming state for an IP
 */
export async function getWarmingState(redis: Redis, ip: string): Promise<WarmingState | null> {
	const entries = (await redis.eval(
		GET_NORMALIZED_WARMING_STATE_LUA,
		1,
		warmingStateKey(ip)
	)) as Array<number | string>;
	if (entries.length === 0) return null;
	const persistedFields: Record<string, string> = {};
	for (let index = 0; index < entries.length; index += 2) {
		persistedFields[String(entries[index])] = String(entries[index + 1]);
	}

	return {
		startedAt: parseInt(persistedFields['startedAt']!, 10),
		currentDay: decodeCanonicalPositiveSafeInteger(
			persistedFields['currentDay'],
			'warming currentDay'
		),
		dailyCap: decodeNormalizedDailyCap(persistedFields['dailyCap']),
		sentToday: parseInt(persistedFields['sentToday'] ?? '0', 10),
		sentTodayReset: persistedFields['sentTodayReset'] ?? '',
		lastEvaluatedDate: persistedFields['lastEvaluatedDate'] ?? '',
		bounceRate: parseFloat(persistedFields['bounceRate'] ?? '0'),
		deferralRate: parseFloat(persistedFields['deferralRate'] ?? '0'),
		phase: (persistedFields['phase'] as WarmingPhase) ?? 'ramp',
		haltCleanDays: sanitizeCount(persistedFields['haltCleanDays']),
	};
}
