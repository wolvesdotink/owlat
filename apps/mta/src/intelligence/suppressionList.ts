/**
 * MTA-Level Suppression List
 *
 * Defense-in-depth check before sending to known-bad addresses.
 * Auto-populated on hard bounces and complaints.
 *
 * Uses dual storage:
 * - Redis Set for O(1) lookup (mta:suppressed)
 * - Redis Hash per entry for metadata (mta:suppressed-meta:{email})
 *
 * Expiry is the sibling concern and lives in `suppressionExpiry.ts`: the
 * due-date index, the batch sweep and the lazy compare-and-delete this file
 * calls on the two read paths. Key names are shared through
 * `suppressionKeys.ts` so neither file spells one out.
 */

import type Redis from 'ioredis';
import { normalizeEmail } from '@owlat/shared';
import { isRecord } from '@owlat/shared/utils/guards';
import { SOFT_BOUNCE_SUPPRESSION_TTL_MS } from '@owlat/shared/softBounceSuppression';
import { logger } from '../monitoring/logger.js';
import { expireIfDue } from './suppressionExpiry.js';
import {
	SUPPRESSION_EXPIRY_ZSET,
	SUPPRESSION_META_PREFIX,
	SUPPRESSION_SET,
} from './suppressionKeys.js';

// The sweep's own surface is re-exported here so this module's published
// exports are byte-identical to what they were before the split and no
// importer had to change.
export {
	SUPPRESSION_SWEEP_BATCH,
	sweepExpiredSuppressions,
	type SuppressionSweepResult,
} from './suppressionExpiry.js';

export type SuppressionReason = 'hard_bounce' | 'soft_bounce' | 'complaint' | 'manual';

/** Default TTL for soft-bounce suppressions: the same window the Convex blocklist applies. */
const SOFT_BOUNCE_TTL_SECONDS = SOFT_BOUNCE_SUPPRESSION_TTL_MS / 1000;

/**
 * The reasons that are evidence about a mailbox rather than a policy choice
 * about it, and therefore never expire.
 */
const PERMANENT_REASONS: ReadonlySet<SuppressionReason> = new Set([
	'hard_bounce',
	'complaint',
	'manual',
]);

const REASONS: ReadonlySet<unknown> = new Set<SuppressionReason>([
	...PERMANENT_REASONS,
	'soft_bounce',
]);

const isReason = (value: unknown): value is SuppressionReason => REASONS.has(value);

const isTimestamp = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value);

/**
 * Stored metadata, or `null` when it is not valid. Every caller treats `null`
 * as "unknown": the address stays suppressed, and neither a Convex mirror
 * write nor a mirror delete may take over or remove a block whose metadata it
 * cannot read.
 */
function decodeSuppressionMeta(raw: string): SuppressionMeta | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	const { reason, source, suppressedAt, expiresAt } = parsed;
	if (!isReason(reason) || !isTimestamp(suppressedAt)) return null;
	if (source !== undefined && typeof source !== 'string') return null;
	if (expiresAt !== undefined && !isTimestamp(expiresAt)) return null;
	return {
		reason,
		...(source === undefined ? {} : { source }),
		suppressedAt,
		...(expiresAt === undefined ? {} : { expiresAt }),
	};
}

function assertPipelineSucceeded(
	results: Array<[Error | null, unknown]> | null,
	operation: string
): void {
	if (results === null) throw new Error(`${operation}: Redis pipeline returned no results`);
	const failure = results.find(([error]) => error !== null)?.[0];
	if (failure) throw new Error(`${operation}: ${failure.message}`, { cause: failure });
}

// A Convex repair must not take ownership of an independently created permanent
// block (e.g. a Postbox hard bounce). Check and publish atomically in Redis.
const WRITE_MIRROR_SCRIPT = `
if (redis.call('GET', KEYS[1]) or '') ~= ARGV[4] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
if ARGV[3] ~= '' then redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
else redis.call('ZREM', KEYS[3], ARGV[1]) end
redis.call('SADD', KEYS[2], ARGV[1])
return 1
`;

async function queueSuppressionWrite(
	redis: Redis,
	pipeline: ReturnType<Redis['pipeline']>,
	email: string,
	meta: SuppressionMeta
): Promise<void> {
	if (meta.source === 'convex-reconcile' || meta.source === 'convex-blocklist') {
		const key = `${SUPPRESSION_META_PREFIX}${email}`;
		for (let attempt = 0; attempt < 5; attempt++) {
			const raw = await redis.get(key);
			if (raw) {
				const previous = decodeSuppressionMeta(raw);
				if (!previous) return;
				if (
					previous.source !== 'convex-blocklist' &&
					previous.source !== 'convex-reconcile' &&
					PERMANENT_REASONS.has(previous.reason)
				)
					return;
			}
			const written = await redis.eval(
				WRITE_MIRROR_SCRIPT,
				3,
				key,
				SUPPRESSION_SET,
				SUPPRESSION_EXPIRY_ZSET,
				email,
				JSON.stringify(meta),
				meta.expiresAt ?? '',
				raw ?? ''
			);
			if (Number(written) === 1) return;
		}
		throw new Error('Suppression changed during every mirror attempt');
	}
	pipeline.set(`${SUPPRESSION_META_PREFIX}${email}`, JSON.stringify(meta));
	if (meta.expiresAt) pipeline.zadd(SUPPRESSION_EXPIRY_ZSET, meta.expiresAt, email);
	else pipeline.zrem(SUPPRESSION_EXPIRY_ZSET, email);
	pipeline.sadd(SUPPRESSION_SET, email);
}

/** Compare-and-delete prevents a reconciliation snapshot erasing a newer block. */
export async function unsuppressMirror(
	redis: Redis,
	email: string,
	source: string,
	suppressedAt: number
): Promise<boolean> {
	if (source !== 'convex-blocklist' && source !== 'convex-reconcile') return false;
	const normalized = normalizeEmail(email);
	const raw = await redis.get(`${SUPPRESSION_META_PREFIX}${normalized}`);
	if (!raw) return false;
	const meta = decodeSuppressionMeta(raw);
	if (!meta) return false;
	if (meta.source !== source || meta.suppressedAt !== suppressedAt) return false;
	const result = await redis.eval(
		`
if redis.call('GET', KEYS[1]) ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[3], ARGV[1])
return redis.call('SREM', KEYS[2], ARGV[1])
`,
		3,
		`${SUPPRESSION_META_PREFIX}${normalized}`,
		SUPPRESSION_SET,
		SUPPRESSION_EXPIRY_ZSET,
		normalized,
		raw
	);
	return Number(result) > 0;
}

export interface SuppressionMeta {
	reason: SuppressionReason;
	source?: string;
	suppressedAt: number;
	expiresAt?: number;
}

/**
 * Check if an email address is on the suppression list. `allowComplaint` lets a
 * recipient pass whose only entry is a complaint: the mailbox works, and the
 * complaint was about other mail.
 */
export async function isSuppressed(
	redis: Redis,
	email: string,
	{ allowComplaint = false }: { allowComplaint?: boolean } = {}
): Promise<boolean> {
	const normalized = normalizeEmail(email);
	const isMember = (await redis.sismember(SUPPRESSION_SET, normalized)) === 1;
	if (!isMember) return false;

	// Check if metadata has an expiry
	const meta = await getMetadata(redis, normalized);
	if (meta?.expiresAt && Date.now() > meta.expiresAt) {
		// Expired — hand the decision to Redis rather than acting on the read
		// above. `expireIfDue` re-reads the metadata inside one script, so a hard
		// bounce that landed while this round trip was in flight is seen and the
		// entry is kept; it reports back whether the address is still suppressed.
		return !(await expireIfDue(redis, normalized));
	}

	return !(allowComplaint && meta?.reason === 'complaint');
}

/**
 * Add an email address to the suppression list
 */
export async function suppress(
	redis: Redis,
	email: string,
	reason: SuppressionReason,
	options?: { source?: string; ttlSeconds?: number; expiresAt?: number }
): Promise<void> {
	const normalized = normalizeEmail(email);
	const now = Date.now();

	const meta: SuppressionMeta = {
		reason,
		source: options?.source,
		suppressedAt: now,
	};

	// A TTL IS IGNORED FOR A PERMANENT REASON, rather than merely unused by
	// today's callers. "A hard bounce or a complaint is never in the due index"
	// is the whole safety argument for the sweep, and honouring an explicit
	// `ttlSeconds` here is the one way to put one there. Nothing passes one
	// today; this makes the claim a property of the code instead of a property
	// of the call sites.
	const ttl = PERMANENT_REASONS.has(reason)
		? undefined
		: (options?.ttlSeconds ?? SOFT_BOUNCE_TTL_SECONDS);
	if (ttl) {
		meta.expiresAt = options?.expiresAt ?? now + ttl * 1000;
		if (meta.expiresAt <= now) return;
	}

	// METADATA BEFORE MEMBERSHIP, and the due date in between. `pipeline()` is
	// not `multi()`: the commands are only batched on the wire, and another
	// client — the sweep — can be served between any two of them. With membership
	// written first, a sweep landing in the gap deletes the address off the OLD
	// metadata and the `SET` below then resurrects that metadata with no
	// membership behind it: not suppressed, plus an orphaned key. Writing the
	// metadata first inverts that: whatever the sweep reads in the gap is already
	// this write's answer, so it keeps the entry and the `SADD` is a no-op repeat.
	const pipeline = redis.pipeline();
	await queueSuppressionWrite(redis, pipeline, normalized, meta);

	// `exec()` resolves with per-command errors instead of rejecting the promise.
	// Inspect every result so `maxmemory noeviction` cannot turn a refused
	// hard-bounce/complaint write into a false success. The throw reaches the
	// delivery effect runner, while the durable Convex row is repaired by the
	// daily reconciliation pass.
	assertPipelineSucceeded(await pipeline.exec(), `suppress ${normalized}`);
	logger.info(
		{ email: normalized, reason, source: options?.source },
		'Address added to suppression list'
	);
}

/**
 * Remove an email address from the suppression list
 */
export async function unsuppress(redis: Redis, email: string): Promise<boolean> {
	const normalized = normalizeEmail(email);
	const pipeline = redis.pipeline();
	pipeline.srem(SUPPRESSION_SET, normalized);
	pipeline.del(`${SUPPRESSION_META_PREFIX}${normalized}`);
	pipeline.zrem(SUPPRESSION_EXPIRY_ZSET, normalized);
	const results = await pipeline.exec();
	assertPipelineSucceeded(results, `unsuppress ${normalized}`);

	const removed = (results?.[0]?.[1] as number) > 0;
	if (removed) {
		logger.info({ email: normalized }, 'Address removed from suppression list');
	}
	return removed;
}

/**
 * Check suppression status with full metadata
 */
export async function getSuppressionStatus(
	redis: Redis,
	email: string
): Promise<{
	suppressed: boolean;
	reason?: SuppressionReason;
	source?: string;
	suppressedAt?: number;
	expiresAt?: number;
}> {
	const normalized = normalizeEmail(email);
	const isMember = await redis.sismember(SUPPRESSION_SET, normalized);
	if (isMember === 0) return { suppressed: false };

	const meta = await getMetadata(redis, normalized);
	if (!meta) return { suppressed: true };

	// Check expiry — same compare-and-delete as `isSuppressed`, so a report can
	// no more destroy a concurrently written permanent entry than a send gate can.
	if (meta.expiresAt && Date.now() > meta.expiresAt) {
		if (await expireIfDue(redis, normalized)) return { suppressed: false };
		// Kept: something re-suppressed the address while we were deciding.
		const fresh = await getMetadata(redis, normalized);
		return fresh ? toStatus(fresh) : { suppressed: false };
	}

	return toStatus(meta);
}

function toStatus(meta: SuppressionMeta): {
	suppressed: boolean;
	reason?: SuppressionReason;
	source?: string;
	suppressedAt?: number;
	expiresAt?: number;
} {
	return {
		suppressed: true,
		reason: meta.reason,
		source: meta.source,
		suppressedAt: meta.suppressedAt,
		expiresAt: meta.expiresAt,
	};
}

/**
 * Bulk suppress multiple addresses.
 *
 * Every imported block is written with its reason's normal policy. Manual,
 * hard-bounce and complaint entries are permanent; only `soft_bounce` expires.
 *
 * Convex reconciliation calls this endpoint to rebuild the Redis mirror from
 * the durable blocklist after a transient MTA/Redis failure.
 */
export async function suppressBulk(
	redis: Redis,
	entries: Array<{ email: string; reason: SuppressionReason; source?: string; expiresAt?: number }>
): Promise<{ suppressed: number }> {
	let count = 0;

	// Process in batches of 100 for pipeline efficiency
	for (let i = 0; i < entries.length; i += 100) {
		const batch = entries.slice(i, i + 100);
		const pipeline = redis.pipeline();

		for (const entry of batch) {
			const normalized = normalizeEmail(entry.email);
			const meta: SuppressionMeta = {
				reason: entry.reason,
				source: entry.source,
				suppressedAt: Date.now(),
			};
			if (!PERMANENT_REASONS.has(entry.reason)) {
				meta.expiresAt = entry.expiresAt ?? meta.suppressedAt + SOFT_BOUNCE_TTL_SECONDS * 1000;
				if (meta.expiresAt <= meta.suppressedAt) continue;
			}

			// Metadata, then de-index, then membership — see `suppress`. It matters
			// MORE here: a 100-entry batch is ~26 KB of commands, past Redis's 16 KB
			// client read buffer, so this pipeline genuinely spans several reads and
			// other clients really are served in the middle of it.
			await queueSuppressionWrite(redis, pipeline, normalized, meta);
		}

		assertPipelineSucceeded(await pipeline.exec(), 'bulk suppress');
		count += batch.length;
	}

	logger.info({ count }, 'Bulk suppression completed');
	return { suppressed: count };
}

/**
 * Export suppression list with metadata (paginated via SSCAN)
 */
export async function exportSuppressionList(
	redis: Redis,
	options?: { reason?: SuppressionReason; cursor?: string; limit?: number }
): Promise<{
	entries: Array<{ email: string; orphan?: true } & Partial<SuppressionMeta>>;
	nextCursor?: string;
}> {
	const limit = options?.limit ?? 100;
	const entries: Array<{ email: string; orphan?: true } & Partial<SuppressionMeta>> = [];
	let cursor = options?.cursor ?? '0';

	// We need to scan more than `limit` since we may filter by reason
	const scanCount = Math.max(limit * 3, 300);

	const [nextCursor, members] = await redis.sscan(SUPPRESSION_SET, cursor, 'COUNT', scanCount);

	for (const email of members) {
		const meta = await getMetadata(redis, email);
		if (!meta) {
			// Metadata-less members are precisely the legacy expiry/torn-write
			// orphans reconciliation must be able to enumerate and remove or repair.
			if (!options?.reason) entries.push({ email, orphan: true });
			continue;
		}

		// Filter by reason if specified
		if (options?.reason && meta.reason !== options.reason) continue;

		entries.push({ email, ...meta });
	}

	return {
		entries,
		nextCursor: nextCursor !== '0' ? nextCursor : undefined,
	};
}

/**
 * Get suppression statistics (counts by reason)
 */
export async function getSuppressionStats(redis: Redis): Promise<{
	total: number;
	byReason: Record<string, number>;
}> {
	const total = await redis.scard(SUPPRESSION_SET);

	// Sample to estimate distribution (full scan would be expensive)
	const byReason: Record<string, number> = {
		hard_bounce: 0,
		soft_bounce: 0,
		complaint: 0,
		manual: 0,
		unknown: 0,
	};

	// Scan a sample of up to 1000 entries
	let cursor = '0';
	let sampled = 0;

	do {
		const [nextCursor, members] = await redis.sscan(SUPPRESSION_SET, cursor, 'COUNT', 200);
		cursor = nextCursor;

		for (const email of members) {
			if (sampled >= 1000) break;
			const meta = await getMetadata(redis, email);
			if (meta?.reason) {
				byReason[meta.reason] = (byReason[meta.reason] ?? 0) + 1;
			} else {
				byReason['unknown'] = (byReason['unknown'] ?? 0) + 1;
			}
			sampled++;
		}
	} while (cursor !== '0' && sampled < 1000);

	// If we sampled less than total, scale up estimates
	if (sampled > 0 && sampled < total) {
		const scale = total / sampled;
		for (const key of Object.keys(byReason)) {
			byReason[key] = Math.round(byReason[key]! * scale);
		}
	}

	return { total, byReason };
}

/**
 * Get metadata for a suppressed email
 */
async function getMetadata(redis: Redis, normalizedEmail: string): Promise<SuppressionMeta | null> {
	const data = await redis.get(`${SUPPRESSION_META_PREFIX}${normalizedEmail}`);
	return data ? decodeSuppressionMeta(data) : null;
}
