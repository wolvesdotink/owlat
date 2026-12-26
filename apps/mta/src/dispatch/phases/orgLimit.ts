/**
 * Phase: per-organization send rate limit.
 *
 * Defers the attempt when the org has hit its daily or hourly send cap.
 * The helper's `retryAfter` (next-hour-or-day rollover) sets the delay.
 *
 * A message whose sender has a relay for this case goes back to routing instead,
 * which answers from the same counters.
 *
 * This phase only checks, so that an org over its limit is turned away before
 * it takes a throttle slot that other orgs share. `orgCountPhase` counts the
 * message once no other phase holds it back.
 */

import * as orgLimits from '../../intelligence/orgLimits.js';
import type { DispatchTerminal, Phase } from '../pipeline.js';
import { canHandBackToRouting } from '../../queue/routingReentryHandoff.js';
import { releaseRoutingReservations } from '../../queue/routingReservations.js';
import type { BasePhaseCtx, PhaseDeps } from '../types.js';

/** What both org-limit phases answer for a message over the limit. */
export async function overLimit(
	deps: PhaseDeps,
	ctx: BasePhaseCtx,
	retryAfter: number | undefined
): Promise<DispatchTerminal> {
	// Read off the ctx: a reservation renewed on the way here is not on the
	// queued job. A waiting message must not keep others off a warming slot or a
	// breaker probe; its next run reserves again.
	await releaseRoutingReservations(ctx.job, deps);
	const reason = `Organization ${ctx.job.organizationId} rate limit reached`;
	return ctx.job.routingLease?.switchesAtSendingLimit && canHandBackToRouting(ctx.job)
		? { kind: 'routing_reentry', reentryReason: 'warming_capacity_changed', reason }
		: { kind: 'defer', delayMs: retryAfter ?? 60_000, reason };
}

export const orgLimitPhase: Phase<BasePhaseCtx, BasePhaseCtx> = {
	name: 'org_limit',
	async run(deps, ctx) {
		const { organizationId, messageId } = ctx.job;
		const limitCheck = await orgLimits.check(deps.redis, organizationId, messageId);
		return limitCheck.allowed
			? { kind: 'continue', ctx }
			: overLimit(deps, ctx, limitCheck.retryAfter);
	},
};
