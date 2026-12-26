/**
 * What the last mile does with a message our own mail server did not take: which
 * answers hand it to the fallback, and how the others make it wait.
 */

import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { GovernedMessageType } from '@owlat/shared';
import type { SendProviderKind } from '../lib/sendProviders';
import { type ForcedFallbackReason } from '../lib/validators/fallbackReason';
import type { MtaRoutingDecisionResult } from '../lib/sendProviders/mta';
import type { ResolvedRoute } from '../lib/sendProviders/routing';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import { selectSendProviderKind } from '../lib/sendProviders/types';
import type { LastMileRoutingDeferred } from './lastMileRouting';
import { heldRetryMs } from './sendRetryPlan';

/** Poll at the deliverability signal's own freshness horizon while held. */
export const POLICY_HOLD_RETRY_MS = 10 * 60 * 1000;

interface FallbackMessage {
	readonly messageType: GovernedMessageType;
	readonly to: string;
	readonly from: string;
	readonly sendId?: string;
}

/** The fallback reason for a relay answer. The breaker's three answers are one reason. */
export function fallbackReasonOf(
	reason: Extract<MtaRoutingDecisionResult, { kind: 'relay' }>['reason']
): ForcedFallbackReason {
	switch (reason) {
		case 'warmup_overflow':
		case 'sending_limit':
		case 'no_owned_ip':
			return reason;
		case 'provider_breaker':
		case 'provider_probe_limit':
		case 'provider_hysteresis':
		case 'relay_allowed':
			return 'breaker_open';
	}
}

/**
 * Resolve the fallback for a message the mail server handed back (or could not be
 * asked about), or the hold that keeps the message when there is none.
 */
export async function routeToFallback(
	ctx: ActionCtx,
	message: FallbackMessage,
	reason: ForcedFallbackReason
): Promise<{ route: ResolvedRoute; providerKind: SendProviderKind } | LastMileRoutingDeferred> {
	const relay = await ctx.runQuery(internal.lib.sendProviders.route.resolveGovernedRelayRoute, {
		messageType: message.messageType,
		to: message.to,
		from: message.from,
		...(message.sendId !== undefined ? { sendId: message.sendId } : {}),
		forceRelayReason: reason,
	});
	const providerKind = selectSendProviderKind(relay.route?.providerType);
	if (
		relay.route &&
		!relay.deferralCode &&
		providerKind &&
		providerKind !== OWN_ARM_TRANSPORT_KIND
	) {
		return { route: relay.route, providerKind };
	}
	// The mail server has already declined this message, so there is nowhere to
	// send it right now. Hold rather than terminalizing a message the policy
	// intends to pause.
	console.warn(`[lastMileRouting] holding delivery: ${relay.deferralCode ?? 'relay_unavailable'}`);
	// Only two of these holds are evidence about the sending identity, and only
	// that may count towards halting the ramp. A daily amount or a sending limit is
	// a schedule WE set: a deployment without a fallback would otherwise halt its
	// own ramp plan by following it. An outage and a `deferralCode` are our own
	// machinery and configuration.
	const isAboutIdentity = reason === 'breaker_open' || reason === 'no_owned_ip';
	return {
		kind: 'defer',
		retryAfterMs: POLICY_HOLD_RETRY_MS,
		hold: 'routing_policy',
		origin: isAboutIdentity && !relay.deferralCode ? 'governed' : 'local',
	};
}

/**
 * How a message waits after the mail server deferred it.
 *
 * Every answer the server gives a reason for clears without anything about the
 * message changing, so it is a hold: counted as routing attempts, it would end the
 * message after a few minutes. An answer without a reason is a fault (a 4xx, an
 * unreadable body), and waiting does not repair one, so the attempts bound it.
 */
export function deferralOf(
	decision: Extract<MtaRoutingDecisionResult, { kind: 'defer' }>,
	startedAt: number,
	now: number
): LastMileRoutingDeferred {
	const heldMs = heldRetryMs(startedAt, now);
	if (decision.isUnreachable) {
		console.warn('[lastMileRouting] holding delivery: MTA_UNREACHABLE');
		return { kind: 'defer', retryAfterMs: heldMs, hold: 'mta_unreachable', origin: 'local' };
	}
	const { origin } = decision;
	const retryAfterMs = Math.max(decision.retryAfterMs, heldMs);
	switch (decision.reason) {
		case undefined:
			return { kind: 'defer', retryAfterMs: decision.retryAfterMs, origin };
		case 'no_owned_ip':
			return { kind: 'defer', retryAfterMs, hold: 'no_sending_ip', origin };
		case 'global_safety':
		case 'global_probe':
			return { kind: 'defer', retryAfterMs, hold: 'routing_policy', origin };
		case 'lease_persistence':
			return { kind: 'defer', retryAfterMs, hold: 'mta_unreachable', origin };
	}
}

/**
 * The fallback for a message whose mail server is away, or null to keep it
 * waiting. Unlike an answer, silence does not say that the mail may go elsewhere,
 * so this asks for the server's last word (`delivery/relaySafety.ts`).
 */
export async function routeAroundOutage(
	ctx: ActionCtx,
	message: FallbackMessage & { readonly startedAt: number }
): Promise<{ route: ResolvedRoute; providerKind: SendProviderKind } | null> {
	const mayRelay = await ctx.runQuery(internal.delivery.relaySafety.mayRelayDuringOutage, {
		waitingSince: message.startedAt,
	});
	if (!mayRelay) return null;
	const fallback = await routeToFallback(ctx, message, 'mta_unreachable');
	return 'providerKind' in fallback ? fallback : null;
}
