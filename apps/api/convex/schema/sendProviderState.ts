/**
 * What this deployment has learned about its send providers from their answers.
 * Beside `schema/delivery.ts`, which has no room left under the file limit.
 */

import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { healthStatusValidator } from '../lib/literalValidators';
import { messageStreamValidator, relayWaitReasonValidator } from '../lib/validators/relayWait';

export const sendProviderStateTables = {
	// Provider Health - tracks email provider health for failover decisions
	providerHealth: defineTable({
		// A `SendTransportKind` (`@owlat/shared`), stored open
		// — see `providerRoutes.providers[].providerType` above.
		providerType: v.string(),
		status: healthStatusValidator,
		// Rolling metrics
		recentSuccesses: v.number(),
		recentFailures: v.number(),
		successRate: v.number(), // 0-1 ratio
		avgLatencyMs: v.number(),
		// Timestamps
		lastCheckedAt: v.number(),
		lastErrorAt: v.optional(v.number()),
		consecutiveFailures: v.number(),
		// Rate-limit and quota answers since the last accepted message. No
		// failures: they never move `status` (`lib/sendProviders/health.ts`).
		limitedInARow: v.optional(v.number()),
		lastLimitedAt: v.optional(v.number()),
	}).index('by_provider_type', ['providerType']),

	// Mail that waits for a relay: at most one row per provider kind and stream,
	// written by the send completion when it holds a Send (`delivery/relayWaits.ts`).
	// A row is never deleted: `retryAt` says whether anything still waits.
	relayWaits: defineTable({
		// A `SendTransportKind`, stored open like `providerHealth.providerType`.
		providerType: v.string(),
		stream: messageStreamValidator,
		reason: relayWaitReasonValidator,
		/** Start of the unbroken stretch in which some mail has been waiting. */
		since: v.number(),
		/** When the last of the waiting mail is tried again. */
		retryAt: v.number(),
	}).index('by_stream_and_provider_type', ['stream', 'providerType']),
};
