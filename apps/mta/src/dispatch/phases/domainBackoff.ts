/**
 * Phase: per-domain connection-failure backoff.
 *
 * Defers the attempt when the recipient domain has had recent connection
 * failures (distinct from SMTP-level intel). The helper tracks exponential
 * backoff per domain.
 *
 * An expiry here counts against whoever caused the failure the backoff stands
 * for. A domain that never answers is the recipient's, unlike the other holds,
 * so it is eventually suppressed. When a host answered and refused us at the
 * greeting or EHLO, and none took the message, the domain is refusing the sender
 * and its recipients stay deliverable.
 */

import { shouldBackoffDomain } from '../../scaling/degradation.js';
import type { Phase } from '../pipeline.js';
import type { BasePhaseCtx } from '../types.js';

export const domainBackoffPhase: Phase<BasePhaseCtx, BasePhaseCtx> = {
	name: 'domain_backoff',
	async run(deps, ctx) {
		const backoff = await shouldBackoffDomain(deps.redis, ctx.domain);
		if (backoff.backoff) {
			return {
				kind: 'defer',
				delayMs: backoff.retryAfter ?? 30_000,
				reason: `Domain ${ctx.domain} connection backoff`,
				bounceCause: backoff.bounceCause ?? 'recipient',
			};
		}
		return { kind: 'continue', ctx };
	},
};
