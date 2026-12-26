/**
 * Phase: domain throttle slot acquire.
 *
 * Defers the attempt (5s) when the adaptive per-IP per-domain rate limit
 * has no slot available. The slot is released implicitly when the matching
 * `domain_throttle_*` effect fires in the outcome reducer.
 */

import * as domainThrottle from '../../intelligence/domainThrottle.js';
import type { DispatchTerminal, Phase } from '../pipeline.js';
import type { CtxWithIp, PhaseDeps } from '../types.js';

/** Take a slot for the ctx's IP, or say how long to wait for one. */
export async function acquireDomainSlot(
	deps: PhaseDeps,
	ctx: CtxWithIp
): Promise<Extract<DispatchTerminal, { kind: 'defer' }> | null> {
	const slotAcquired = await domainThrottle.acquireSlot(
		deps.redis,
		ctx.ip,
		ctx.destination.throttleKey,
		ctx.destination.providerKey
	);
	if (slotAcquired) return null;
	return {
		kind: 'defer',
		delayMs: 5_000,
		reason: `Rate limit exceeded for ${ctx.ip} → ${ctx.destination.throttleKey}`,
	};
}

export const acquireSlotPhase: Phase<CtxWithIp, CtxWithIp> = {
	name: 'acquire_slot',
	async run(deps, ctx) {
		return (await acquireDomainSlot(deps, ctx)) ?? { kind: 'continue', ctx };
	},
};
