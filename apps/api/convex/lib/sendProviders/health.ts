/**
 * Send provider health (module).
 *
 * Renamed from `lib/emailProviders/healthTracker.ts`; identical
 * content, moved alongside its consumers (the **Send dispatch (helper)** is
 * now the only writer; `resolveRoute` is the only reader of the all-providers
 * snapshot).
 *
 * Health thresholds:
 *   - healthy: success rate >= 90%
 *   - degraded: success rate >= 50% but < 90%
 *   - down: success rate < 50% or >= 5 consecutive failures
 *
 * A rate limit, a used-up quota or a paused account is neither a success nor a
 * failure: the provider works, the account may not send right now. It is counted apart,
 * and only `priority_failover` and `workload_split` act on it
 * (`routableHealthStatus`).
 */

import { v } from 'convex/values';
import type { Doc } from '../../_generated/dataModel';
import { internalMutation } from '../writeFence';
import { countAcceptedSend } from './accountLimits';
import { QUOTA_RETRY_AFTER_MS } from './errors';
import { OWN_ARM_TRANSPORT_KIND } from './strategies/adaptive_mix';

type HealthStatus = 'healthy' | 'degraded' | 'down';

const HEALTH_THRESHOLDS = {
	/** Below this success rate, provider is considered "down" */
	DOWN_THRESHOLD: 0.5,
	/** Below this success rate (but above down), provider is "degraded" */
	DEGRADED_THRESHOLD: 0.9,
	/** Consecutive failures to trigger "down" status */
	MAX_CONSECUTIVE_FAILURES: 5,
	/** Window size for rolling metrics (number of sends tracked) */
	ROLLING_WINDOW: 100,
} as const;

/** How long our own server is passed over after its last failure. */
const OWN_SERVER_RETRY_AFTER_MS = 5 * 60 * 1000;

function calculateStatus(successRate: number, consecutiveFailures: number): HealthStatus {
	if (
		consecutiveFailures >= HEALTH_THRESHOLDS.MAX_CONSECUTIVE_FAILURES ||
		successRate < HEALTH_THRESHOLDS.DOWN_THRESHOLD
	) {
		return 'down';
	}
	if (successRate < HEALTH_THRESHOLDS.DEGRADED_THRESHOLD) {
		return 'degraded';
	}
	return 'healthy';
}

/**
 * The status routing reads: `down` while a provider has answered with nothing
 * but limits, so a failover route moves on to one that has room. Once the last
 * limit is as old as the wait for a used-up quota, the provider is asked again.
 *
 * Only an accepted message ends `down`, and a provider that is passed over gets
 * none. Our own server is therefore asked again after a pause. A message it cannot
 * take waits. Another provider may refuse one for good, so it stays `down`.
 */
export function routableHealthStatus(
	record: Pick<
		Doc<'providerHealth'>,
		'providerType' | 'status' | 'limitedInARow' | 'lastLimitedAt' | 'lastErrorAt'
	>,
	now: number
): HealthStatus {
	const isAtItsLimit =
		(record.limitedInARow ?? 0) >= HEALTH_THRESHOLDS.MAX_CONSECUTIVE_FAILURES &&
		record.lastLimitedAt !== undefined &&
		now - record.lastLimitedAt < QUOTA_RETRY_AFTER_MS;
	if (isAtItsLimit) return 'down';
	const isDueAgain =
		record.status === 'down' &&
		record.providerType === OWN_ARM_TRANSPORT_KIND &&
		now - (record.lastErrorAt ?? 0) >= OWN_SERVER_RETRY_AFTER_MS;
	return isDueAgain ? 'degraded' : record.status;
}

/**
 * Record the result of a send attempt for a provider.
 * Updates rolling success/failure counts, latency, and health status.
 * The **Send dispatch (helper)** is the only writer.
 */
export const recordSendResult = internalMutation({
	args: {
		providerType: v.string(),
		success: v.boolean(),
		/** The provider declined for a limit or a pause of the account. Absent on a call scheduled by an older release. */
		isLimited: v.optional(v.boolean()),
		latencyMs: v.number(),
	},
	handler: async (ctx, args) => {
		const now = Date.now();

		// Find or create the health record for this provider
		const record = await ctx.db
			.query('providerHealth')
			.withIndex('by_provider_type', (q) => q.eq('providerType', args.providerType))
			.first();

		if (args.isLimited && !args.success) {
			const limited = {
				limitedInARow: (record?.limitedInARow ?? 0) + 1,
				lastLimitedAt: now,
				lastCheckedAt: now,
			};
			if (record) {
				await ctx.db.patch(record._id, limited);
				return;
			}
			await ctx.db.insert('providerHealth', {
				providerType: args.providerType,
				status: 'healthy',
				recentSuccesses: 0,
				recentFailures: 0,
				successRate: 1,
				avgLatencyMs: args.latencyMs,
				consecutiveFailures: 0,
				...limited,
			});
			return;
		}

		if (!record) {
			const id = await ctx.db.insert('providerHealth', {
				providerType: args.providerType,
				status: 'healthy',
				recentSuccesses: args.success ? 1 : 0,
				recentFailures: args.success ? 0 : 1,
				successRate: args.success ? 1 : 0,
				avgLatencyMs: args.latencyMs,
				lastCheckedAt: now,
				lastErrorAt: args.success ? undefined : now,
				consecutiveFailures: args.success ? 0 : 1,
				...(args.success ? { sentByHour: countAcceptedSend(undefined, now) } : {}),
			});
			return await ctx.db.get(id);
		}

		// Update counters with exponential decay (approximate rolling window)
		// Decay factor: keep ~99% of history each update
		const decayFactor = 0.99;
		const newSuccesses = record.recentSuccesses * decayFactor + (args.success ? 1 : 0);
		const newFailures = record.recentFailures * decayFactor + (args.success ? 0 : 1);
		const total = newSuccesses + newFailures;
		const successRate = total > 0 ? newSuccesses / total : 1;

		// Update consecutive failures
		const consecutiveFailures = args.success ? 0 : record.consecutiveFailures + 1;

		// Update average latency (exponential moving average)
		const avgLatencyMs = record.avgLatencyMs * 0.9 + args.latencyMs * 0.1;

		const status = calculateStatus(successRate, consecutiveFailures);

		await ctx.db.patch(record._id, {
			recentSuccesses: newSuccesses,
			recentFailures: newFailures,
			successRate,
			avgLatencyMs,
			lastCheckedAt: now,
			lastErrorAt: args.success ? record.lastErrorAt : now,
			consecutiveFailures,
			status,
			...(args.success
				? {
						limitedInARow: undefined,
						lastLimitedAt: undefined,
						sentByHour: countAcceptedSend(record.sentByHour, now),
					}
				: {}),
		});
	},
});
