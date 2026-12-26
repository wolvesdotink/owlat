/**
 * Why a message left through the fallback provider instead of our own server.
 *
 * Two kinds of reason, and the difference decides what happens when the fallback
 * cannot take the message:
 *
 *   - a CAPACITY reason: the own server works but has no room today. Without a
 *     usable fallback the message simply waits there, so the route falls back to
 *     the own server.
 *   - every other reason: the own server should not or cannot carry the message.
 *     Without a usable fallback it is held.
 */

import { type Infer, v } from 'convex/values';

/** The reasons the last mile hands to route resolution; a snapshot signal has none. */
export const forcedFallbackReasonValidator = v.union(
	v.literal('breaker_open'),
	v.literal('warmup_overflow'),
	v.literal('sending_limit'),
	v.literal('no_owned_ip'),
	v.literal('mta_unreachable')
);
export type ForcedFallbackReason = Infer<typeof forcedFallbackReasonValidator>;

export type CapacityFallbackReason = Extract<
	ForcedFallbackReason,
	'warmup_overflow' | 'sending_limit'
>;

export function isCapacityFallbackReason(
	reason: ForcedFallbackReason
): reason is CapacityFallbackReason {
	return reason === 'warmup_overflow' || reason === 'sending_limit';
}

/**
 * Every reason a Send can record: the ones above and the signals that move mail
 * to the fallback (`deliverabilityInput` does not compile with one missing here).
 */
export const fallbackReasonValidator = v.union(
	...forcedFallbackReasonValidator.members,
	v.literal('ip_quarantined'),
	v.literal('dnsbl_listed'),
	v.literal('persistent_defers')
);
export type FallbackReason = Infer<typeof fallbackReasonValidator>;
