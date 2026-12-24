/**
 * [10] Graceful Degradation Handler
 *
 * Monitors system health and applies back-pressure or failover
 * when infrastructure components fail.
 */

import type Redis from 'ioredis';
import type { Queue } from 'groupmq';
import type { EmailJob } from '../types.js';
import { isRedisHealthy } from '../redis.js';
import { logger } from '../monitoring/logger.js';
import { createHash } from 'crypto';
import { nextDelay, type RetryPolicy } from '@owlat/shared/retryPolicy';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import {
	DURABLE_EFFECT_IDEMPOTENCY_TTL_MS,
	type DurableEffectIdentity,
} from '../lib/effectCheckpoint.js';

const BACKPRESSURE_QUEUE_THRESHOLD = 10_000;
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
	backpressure: boolean;
	allIpsBlocked: boolean;
}

/** How old a queue depth may be when it decides on backpressure. */
const QUEUE_DEPTH_MAX_AGE_MS = 1_000;

interface QueueDepthRead {
	readAt: number;
	depth: Promise<number>;
}
const queueDepthReads = new WeakMap<object, QueueDepthRead>();

/**
 * The queue's waiting depth, read from Redis at most once per
 * {@link QUEUE_DEPTH_MAX_AGE_MS}. GroupMQ counts one set per recipient domain in
 * a script that blocks Redis, so counting for every /send makes a campaign's
 * intake slower the more domains are already waiting. The threshold is a soft
 * limit: a second of intake past it does no harm. A failed read is not kept.
 */
function recentQueueDepth(queue: Pick<Queue<EmailJob>, 'getWaitingCount'>): Promise<number> {
	const now = performance.now();
	const last = queueDepthReads.get(queue);
	if (last && now - last.readAt < QUEUE_DEPTH_MAX_AGE_MS) return last.depth;
	const read: QueueDepthRead = { readAt: now, depth: queue.getWaitingCount() };
	queueDepthReads.set(queue, read);
	read.depth.catch(() => {
		if (queueDepthReads.get(queue) === read) queueDepthReads.delete(queue);
	});
	return read.depth;
}

/**
 * Check overall system health for the /send endpoint
 * Returns the degradation state which determines if new work can be accepted
 */
export async function checkSystemHealth(
	redis: Redis,
	queue: Pick<Queue<EmailJob>, 'getWaitingCount'>
): Promise<DegradationState> {
	const redisOk = await isRedisHealthy();
	let backpressure = false;
	let allIpsBlocked = false;

	if (redisOk) {
		// GroupMQ's waiting structures are the queue source of truth. Delayed jobs
		// are a subset while healthy, so adding them would double-count retries.
		try {
			const depth = await recentQueueDepth(queue);
			if (depth > BACKPRESSURE_QUEUE_THRESHOLD) {
				backpressure = true;
			}
		} catch {
			// Non-critical
		}

		// Check if all IPs are blocked
		try {
			allIpsBlocked = (await redis.get('mta:emergency:all_ips_blocked')) === '1';
		} catch {
			// Non-critical
		}
	}

	return {
		redisHealthy: redisOk,
		backpressure,
		allIpsBlocked,
	};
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
 * Record a domain connection failure: no host could be reached, or every host
 * refused us at the greeting or EHLO.
 * Applies exponential backoff per domain
 *
 * `bounceCause` is `sender` when the servers answered and refused us, and
 * `recipient` when none could be reached. The last failure decides.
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
