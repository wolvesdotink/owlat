/**
 * Relay pacing (module): a relay account's own limits, applied before a message
 * is handed over, so the relay does not have to refuse it.
 *
 *   - The rate: a send takes a slot in a token bucket and waits for it inside
 *     its worker. The send pools bound how many can wait, so a slow account
 *     slows the queue and nothing else schedules the mail.
 *   - The 24 hour quota: campaigns stop at their share and are held like mail a
 *     relay refused for its quota. Other mail is not held for it here: our count
 *     can be ahead of the provider's, and the provider refuses on its own.
 *
 * An account without known limits is not paced.
 */

import { v } from 'convex/values';
import { SECOND, type RateLimitConfig } from '@convex-dev/rate-limiter';
import { internal } from '../_generated/api';
import type { DatabaseReader } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { rateLimiter } from '../lib/rateLimiter';
import { messageStreamValidator } from '../lib/validators/relayWait';
import { relayLimitFields } from '../lib/validators/relayLimits';
import {
	CAMPAIGN_SHARE,
	effectiveRelayLimits,
	isAccountReadDue,
	isCampaignQuotaUsed,
	sentInLast24Hours,
} from '../lib/sendProviders/accountLimits';
import { isSendProviderKind, sendProviderCatalogEntry } from '../lib/sendProviders/catalog';

/**
 * The longest a worker waits for its slot. Every send the pools let through at
 * once fits into it at one message per second; past it the send is held.
 */
const MAX_SLOT_WAIT_SECONDS = 30;
/** Slots per second one bucket document takes without write conflicts. */
const SLOTS_PER_SHARD = 50;

export type RelaySlot =
	| { kind: 'go'; waitMs: number }
	| { kind: 'hold'; reason: 'quota' }
	| { kind: 'hold'; reason: 'rate'; retryAfterMs: number };

/** A capacity of one spreads the sends evenly: a full bucket would double the first second. */
function slotConfig(perSecond: number): RateLimitConfig {
	return {
		kind: 'token bucket',
		rate: perSecond,
		period: SECOND,
		capacity: 1,
		maxReserved: perSecond * MAX_SLOT_WAIT_SECONDS,
		shards: Math.ceil(perSecond / SLOTS_PER_SHARD),
	};
}

export const relayLimitsRow = (db: DatabaseReader, providerType: string) =>
	db
		.query('relayLimits')
		.withIndex('by_provider_type', (q) => q.eq('providerType', providerType))
		.first();

export const providerHealthRow = (db: DatabaseReader, providerType: string) =>
	db
		.query('providerHealth')
		.withIndex('by_provider_type', (q) => q.eq('providerType', providerType))
		.first();

/** May this message go to the relay, and after how long? */
export const takeSlot = internalMutation({
	args: { providerType: v.string(), stream: messageStreamValidator },
	handler: async (ctx, { providerType, stream }): Promise<RelaySlot> => {
		const now = Date.now();
		const row = await relayLimitsRow(ctx.db, providerType);
		if (
			isSendProviderKind(providerType) &&
			sendProviderCatalogEntry(providerType).reportsAccountLimits &&
			isAccountReadDue(row, now)
		) {
			// Claimed here, so the sends that follow do not ask as well.
			if (row) await ctx.db.patch(row._id, { lastReadAt: now });
			else await ctx.db.insert('relayLimits', { providerType, lastReadAt: now });
			await ctx.scheduler.runAfter(0, internal.delivery.relayAccountRead.read, { providerType });
		}

		const { maxPerSecond, maxPer24Hours } = effectiveRelayLimits(row, now);
		if (stream === 'campaign' && maxPer24Hours !== undefined) {
			const health = await providerHealthRow(ctx.db, providerType);
			if (isCampaignQuotaUsed(row, health?.sentByHour, now)) {
				return { kind: 'hold', reason: 'quota' };
			}
		}
		if (maxPerSecond === undefined) return { kind: 'go', waitMs: 0 };

		let waitMs = 0;
		// Campaign mail takes a slot in its own, slower bucket first. That one keeps
		// the shared bucket from filling up with campaign mail.
		const buckets =
			stream === 'campaign'
				? [
						{ name: 'relayCampaignSlot', perSecond: maxPerSecond * CAMPAIGN_SHARE },
						{ name: 'relaySlot', perSecond: maxPerSecond },
					]
				: [{ name: 'relaySlot', perSecond: maxPerSecond }];
		for (const { name, perSecond } of buckets) {
			const slot = await rateLimiter.limit(ctx, name, {
				key: providerType,
				config: slotConfig(perSecond),
				reserve: true,
			});
			if (!slot.ok) return { kind: 'hold', reason: 'rate', retryAfterMs: slot.retryAfter };
			waitMs = Math.max(waitMs, slot.retryAfter ?? 0);
		}
		return { kind: 'go', waitMs: Math.ceil(waitMs) };
	},
});

/** Store what the provider reported, or that it did not. */
export const recordAccountRead = internalMutation({
	args: {
		providerType: v.string(),
		reading: v.union(v.object({ ...relayLimitFields, sentLast24Hours: v.number() }), v.null()),
	},
	handler: async (ctx, { providerType, reading }): Promise<null> => {
		const now = Date.now();
		const row = await relayLimitsRow(ctx.db, providerType);
		if (!row) return null;
		if (reading === null) {
			await ctx.db.patch(row._id, { readFailedAt: now });
			return null;
		}
		const health = await providerHealthRow(ctx.db, providerType);
		const { sentLast24Hours, ...limits } = reading;
		await ctx.db.patch(row._id, {
			account: {
				...limits,
				sentElsewhere: Math.max(0, sentLast24Hours - sentInLast24Hours(health?.sentByHour, now)),
				readAt: now,
			},
			readFailedAt: undefined,
		});
		return null;
	},
});
