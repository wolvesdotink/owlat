/**
 * [10] Graceful Degradation Handler
 *
 * Monitors system health and applies back-pressure or failover
 * when infrastructure components fail.
 */

import type Redis from 'ioredis';
import { isRedisHealthy } from '../redis.js';
import { logger } from '../monitoring/logger.js';
import { createHash } from 'crypto';
import { nextDelay, type RetryPolicy } from '@owlat/shared/retryPolicy';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import {
	DURABLE_EFFECT_IDEMPOTENCY_TTL_MS,
	type DurableEffectIdentity,
} from '../lib/effectCheckpoint.js';

/** 30 s after the first failure, doubling per failure, capped at 10 min. */
const DOMAIN_FAILURE_BACKOFF = {
	baseMs: 30_000,
	factor: 2,
	capMs: 600_000,
} as const satisfies RetryPolicy;
const DOMAIN_FAILURE_PREFIX = 'mta:domain-fail:';

// The idempotent path counts and schedules in one script, so the increment, the
// receipt and the retry time stay atomic. It cannot call nextDelay; it takes
// the same policy's numbers as arguments and evaluates the same curve
// (base * factor ^ (count - 1), capped), which the parity test pins.
const RECORD_DOMAIN_FAILURE_ONCE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
local count = redis.call('HINCRBY', KEYS[1], 'count', 1)
local delay = math.min(tonumber(ARGV[2]) * (tonumber(ARGV[5]) ^ (count - 1)), tonumber(ARGV[3]))
redis.call('HSET', KEYS[1], 'retryAt', tostring(tonumber(ARGV[1]) + delay))
redis.call('HSET', KEYS[1], 'bounceCause', ARGV[6])
redis.call('PEXPIRE', KEYS[1], math.max(3600000, delay))
redis.call('SET', KEYS[2], 'recorded', 'PX', ARGV[4])
return {count, delay}
`;

function domainFailureKey(domain: string): string {
	return `${DOMAIN_FAILURE_PREFIX}{${domain}}:state`;
}

function domainFailureReceiptKey(domain: string, identity: DurableEffectIdentity): string {
	return `${DOMAIN_FAILURE_PREFIX}{${domain}}:effect:${createHash('sha256').update(identity).digest('hex')}`;
}

export interface DegradationState {
	redisHealthy: boolean;
	allIpsBlocked: boolean;
}

/**
 * What stops every message at the intake, whatever its class. How full the
 * queue is depends on the class: see `isIntakeFull` in `queue/intakeLimit.ts`.
 */
export async function checkSystemHealth(redis: Redis): Promise<DegradationState> {
	const redisOk = await isRedisHealthy();
	let allIpsBlocked = false;

	if (redisOk) {
		// Check if all IPs are blocked
		try {
			allIpsBlocked = (await redis.get('mta:emergency:all_ips_blocked')) === '1';
		} catch {
			// Non-critical
		}
	}

	return { redisHealthy: redisOk, allIpsBlocked };
}

/**
 * Check if sends to a specific domain should be backed off
 * (connection-level failures, distinct from SMTP-level throttle/intel).
 *
 * An elapsed window lets the next attempt through but keeps the failure count,
 * so a domain that fails again takes the next step of the backoff instead of
 * restarting at its base. Only a delivery (`clearDomainFailure`) resets it, or
 * the key's TTL once the domain has had no failure for an hour.
 *
 * `bounceCause` says who a message that expires inside the window counts
 * against. State that names nobody reads as a connection failure.
 */
export async function shouldBackoffDomain(
	redis: Redis,
	domain: string
): Promise<{
	backoff: boolean;
	retryAfter?: number;
	bounceCause?: BounceCause;
}> {
	const key = domainFailureKey(domain);
	const [data, cause] = await redis.hmget(key, 'retryAt', 'bounceCause');
	if (!data) return { backoff: false };

	const retryAt = parseInt(data, 10);
	const now = Date.now();
	if (!Number.isFinite(retryAt) || now >= retryAt) return { backoff: false };

	return {
		backoff: true,
		retryAfter: retryAt - now,
		bounceCause: cause === 'sender' ? 'sender' : 'recipient',
	};
}

/**
 * Record a domain connection failure: no host got as far as MAIL FROM.
 * Applies exponential backoff per domain
 *
 * `bounceCause` is `sender` when a host answered and refused us, and `recipient`
 * when none could be reached. The last failure decides.
 */
export async function recordDomainFailure(
	redis: Redis,
	domain: string,
	bounceCause: BounceCause,
	idempotencyIdentity?: DurableEffectIdentity
): Promise<void> {
	const key = domainFailureKey(domain);
	if (idempotencyIdentity) {
		const result = (await redis.eval(
			RECORD_DOMAIN_FAILURE_ONCE_LUA,
			2,
			key,
			domainFailureReceiptKey(domain, idempotencyIdentity),
			String(Date.now()),
			String(DOMAIN_FAILURE_BACKOFF.baseMs),
			String(DOMAIN_FAILURE_BACKOFF.capMs),
			String(DURABLE_EFFECT_IDEMPOTENCY_TTL_MS),
			String(DOMAIN_FAILURE_BACKOFF.factor),
			bounceCause
		)) as [number, number] | number;
		if (!Array.isArray(result)) return;
		logger.warn(
			{ domain, delay: Number(result[1]), failureCount: Number(result[0]) },
			'Domain connection failure — backing off'
		);
		return;
	}

	const count = await redis.hincrby(key, 'count', 1);

	const delay = nextDelay(DOMAIN_FAILURE_BACKOFF, count - 1);
	const retryAt = Date.now() + delay;

	await redis.hset(key, 'retryAt', String(retryAt), 'bounceCause', bounceCause);
	await redis.pexpire(key, Math.max(3_600_000, delay));

	logger.warn({ domain, delay, failureCount: count }, 'Domain connection failure — backing off');
}

/**
 * Clear domain failure state (on successful connection)
 */
export async function clearDomainFailure(redis: Redis, domain: string): Promise<void> {
	await redis.del(domainFailureKey(domain));
}
