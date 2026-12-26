/** The stored counts behind the limits in `attemptLimit.ts`. */

import { v } from 'convex/values';
import { sha256Hex } from '../lib/aiRouting/routeDigest';
import { rateLimiter } from '../lib/rateLimiter';
import { internalMutation } from '../lib/writeFence';

/**
 * One of 65,536 shards. Strangers choose the addresses they try and can hold
 * many client addresses, and limiter rows are never swept, so the keys they can
 * reach come from a fixed set.
 */
export function shard(value: string): string {
	return sha256Hex(value).slice(0, 4);
}

function clientLimitFor(path: string) {
	if (path === '/request-password-reset' || path === '/send-verification-email') {
		return 'authMailPerIp';
	}
	return /^\/(sign-in|sign-up|change-password|change-email|two-factor)(\/|$)/.test(path)
		? 'authGuessPerIp'
		: 'authRequestPerIp';
}

/** Take one slot of a client's allowance; the wait in ms when there is none left. */
export const chargeClient = internalMutation({
	args: { path: v.string(), ip: v.string() },
	handler: async (ctx, { path, ip }): Promise<number | null> => {
		const { ok, retryAfter } = await rateLimiter.limit(ctx, clientLimitFor(path), {
			key: `${path}:${shard(ip)}`,
		});
		return ok ? null : retryAfter;
	},
});

/** Take one password attempt; the wait in ms when there is none left. */
export const chargePasswordAttempt = internalMutation({
	args: { key: v.string() },
	handler: async (ctx, { key }): Promise<number | null> => {
		const { ok, retryAfter } = await rateLimiter.limit(ctx, 'authPasswordAttempt', { key });
		return ok ? null : retryAfter;
	},
});

/** Give the attempt back: the password was right. */
export const refundPasswordAttempt = internalMutation({
	args: { key: v.string() },
	handler: async (ctx, { key }): Promise<void> => {
		await rateLimiter.credit(ctx, 'authPasswordAttempt', { key });
	},
});
