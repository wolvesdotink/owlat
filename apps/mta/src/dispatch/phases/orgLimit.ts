/**
 * Phase: per-organization send rate limit.
 *
 * Defers the attempt when the org has hit its daily or hourly send cap.
 * The helper's `retryAfter` (next-hour-or-day rollover) sets the delay.
 *
 * This phase only checks, so that an org over its limit is turned away before
 * it takes a throttle slot that other orgs share. `orgCountPhase` counts the
 * message once no other phase holds it back.
 */

import * as orgLimits from '../../intelligence/orgLimits.js';
import type { DispatchTerminal, Phase } from '../pipeline.js';
import type { BasePhaseCtx } from '../types.js';

/** The defer both org-limit phases answer with. */
export function overLimit(ctx: BasePhaseCtx, retryAfter: number | undefined): DispatchTerminal {
	return {
		kind: 'defer',
		delayMs: retryAfter ?? 60_000,
		reason: `Organization ${ctx.job.organizationId} rate limit reached`,
	};
}

export const orgLimitPhase: Phase<BasePhaseCtx, BasePhaseCtx> = {
	name: 'org_limit',
	async run(deps, ctx) {
		const { organizationId, messageId } = ctx.job;
		const limitCheck = await orgLimits.check(deps.redis, organizationId, messageId);
		return limitCheck.allowed ? { kind: 'continue', ctx } : overLimit(ctx, limitCheck.retryAfter);
	},
};
