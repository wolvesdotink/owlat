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
import type { Doc } from '../_generated/dataModel';
import type { DatabaseReader, MutationCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { rateLimiter } from '../lib/rateLimiter';
import { messageStreamValidator } from '../lib/validators/relayWait';
import { relayLimitFields } from '../lib/validators/relayLimits';
import {
	CAMPAIGN_SHARE,
	effectiveRelayLimits,
	isAccountReadDue,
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

export type RelaySlot = { kind: 'go'; waitMs: number } | { kind: 'hold'; retryAfterMs: number };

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

/**
 * Store limits of an account. A changed rate starts with empty buckets: the
 * slots reserved at a faster rate would take minutes to work off at a slower one.
 */
export async function saveRelayLimits(
	ctx: MutationCtx,
	providerType: string,
	change: Partial<Doc<'relayLimits'>>
): Promise<void> {
	const now = Date.now();
	const row = await relayLimitsRow(ctx.db, providerType);
	if (row) await ctx.db.patch(row._id, change);
	else await ctx.db.insert('relayLimits', { ...change, providerType });
	const saved = await relayLimitsRow(ctx.db, providerType);
	if (
		effectiveRelayLimits(row, now).maxPerSecond === effectiveRelayLimits(saved, now).maxPerSecond
	) {
		return;
	}
	for (const name of ['relayCampaignSlot', 'relaySlot']) {
		await rateLimiter.reset(ctx, name, { key: providerType });
	}
}

/** Is the account due to be read? The caller then reads it: nobody else will for a while. */
async function claimDueRead(
	ctx: MutationCtx,
	providerType: string,
	row: Doc<'relayLimits'> | null,
	now: number
): Promise<boolean> {
	if (
		!isSendProviderKind(providerType) ||
		!sendProviderCatalogEntry(providerType).reportsAccountLimits ||
		!isAccountReadDue(row, now)
	) {
		return false;
	}
	if (row) await ctx.db.patch(row._id, { lastReadAt: now });
	else await ctx.db.insert('relayLimits', { providerType, lastReadAt: now });
	return true;
}

/** For a caller that waits for the reading: a campaign, before it plans its day. */
export const claimAccountRead = internalMutation({
	args: { providerType: v.string() },
	handler: async (ctx, { providerType }): Promise<boolean> =>
		await claimDueRead(ctx, providerType, await relayLimitsRow(ctx.db, providerType), Date.now()),
});

async function readAccountWhenDue(
	ctx: MutationCtx,
	providerType: string,
	row: Doc<'relayLimits'> | null,
	now: number
): Promise<void> {
	if (!(await claimDueRead(ctx, providerType, row, now))) return;
	await ctx.scheduler.runAfter(0, internal.delivery.relayAccountRead.read, { providerType });
}

/**
 * For a campaign held for its quota, which takes no slot. With only such mail
 * waiting, nothing else would notice that the account has room again.
 */
export const refreshAccount = internalMutation({
	args: { providerType: v.string() },
	handler: async (ctx, { providerType }): Promise<null> => {
		const row = await relayLimitsRow(ctx.db, providerType);
		await readAccountWhenDue(ctx, providerType, row, Date.now());
		return null;
	},
});

/**
 * When may this message go to the relay? The 24 hour quota is not answered here
 * but by the routing query: every accepted send writes the health row it is
 * counted on, so reading that row would conflict with the sends paced here.
 */
export const takeSlot = internalMutation({
	args: { providerType: v.string(), stream: messageStreamValidator },
	handler: async (ctx, { providerType, stream }): Promise<RelaySlot> => {
		const now = Date.now();
		const row = await relayLimitsRow(ctx.db, providerType);
		await readAccountWhenDue(ctx, providerType, row, now);
		const { maxPerSecond } = effectiveRelayLimits(row, now);
		if (maxPerSecond === undefined) return { kind: 'go', waitMs: 0 };

		const shared = {
			key: providerType,
			config: slotConfig(maxPerSecond),
			reserve: true,
		};
		let waitMs = 0;
		// Campaign mail takes a slot in its own, slower bucket first. That one keeps
		// the shared bucket from filling up with campaign mail.
		if (stream === 'campaign') {
			// Asked first: the campaign slot would be lost if the shared bucket refused.
			const room = await rateLimiter.check(ctx, 'relaySlot', shared);
			if (!room.ok) return { kind: 'hold', retryAfterMs: room.retryAfter };
			const slot = await rateLimiter.limit(ctx, 'relayCampaignSlot', {
				...shared,
				config: slotConfig(maxPerSecond * CAMPAIGN_SHARE),
			});
			if (!slot.ok) return { kind: 'hold', retryAfterMs: slot.retryAfter };
			waitMs = slot.retryAfter ?? 0;
		}
		const slot = await rateLimiter.limit(ctx, 'relaySlot', shared);
		if (!slot.ok) return { kind: 'hold', retryAfterMs: slot.retryAfter };
		waitMs = Math.max(waitMs, slot.retryAfter ?? 0);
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
		if (reading === null) {
			await saveRelayLimits(ctx, providerType, { readFailedAt: now });
			return null;
		}
		const health = await providerHealthRow(ctx.db, providerType);
		const { sentLast24Hours, ...limits } = reading;
		await saveRelayLimits(ctx, providerType, {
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
