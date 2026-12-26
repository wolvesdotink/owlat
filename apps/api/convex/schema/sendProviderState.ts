/**
 * What this deployment has learned about its send providers from their answers.
 * Beside `schema/delivery.ts`, which has no room left under the file limit.
 */

import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { healthStatusValidator } from '../lib/literalValidators';
import { relayLimitFields } from '../lib/validators/relayLimits';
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
		// Rate-limit, quota and paused-account answers since the last accepted message. No
		// failures: they never move `status` (`lib/sendProviders/health.ts`).
		limitedInARow: v.optional(v.number()),
		lastLimitedAt: v.optional(v.number()),
		// Accepted messages per clock hour, one day back. What a 24 hour quota is
		// measured against (`lib/sendProviders/accountLimits.ts`).
		sentByHour: v.optional(v.array(v.object({ hour: v.number(), count: v.number() }))),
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

	// How much a relay account may send: at most one row per provider kind, and
	// none for a provider without known limits (`delivery/relayPacing.ts`).
	relayLimits: defineTable({
		// A `SendTransportKind`, stored open like `providerHealth.providerType`.
		providerType: v.string(),
		/** What the provider's API answered last. */
		account: v.optional(
			v.object({
				...relayLimitFields,
				/** Sent in the last 24 hours by anything but this deployment. */
				sentElsewhere: v.number(),
				readAt: v.number(),
			})
		),
		/** The last try to read `account`, and when it failed if it did. */
		lastReadAt: v.optional(v.number()),
		readFailedAt: v.optional(v.number()),
		/** What an operator entered. */
		operator: v.optional(
			v.object({ ...relayLimitFields, updatedAt: v.number(), updatedBy: v.string() })
		),
	}).index('by_provider_type', ['providerType']),
};
