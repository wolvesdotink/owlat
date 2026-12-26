/**
 * The worker's side of `relayPacing.ts`: wait for the turn of one message, or
 * say why it has to be held.
 */

import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import { QUOTA_RETRY_AFTER_MS } from '../lib/sendProviders/errors';
import { logWarn } from '../lib/runtimeLog';
import type { GovernedMessageType } from '@owlat/shared';

export interface RelayHold {
	readonly hold: 'relay_quota_used' | 'relay_throttled';
	readonly retryAfterMs: number;
}

const warn = (message: string, providerType: string, error: unknown) =>
	logWarn(message, {
		providerType,
		error: error instanceof Error ? error.message : 'unknown',
	});

/**
 * Resolves with `null` once the message may go. Pacing only saves refusals, so a
 * failure to take a slot (a write conflict under load) lets the message go as if
 * the account had no limits.
 */
export async function waitForRelaySlot(
	ctx: ActionCtx,
	providerType: string,
	messageType: GovernedMessageType,
	isQuotaUsed: boolean
): Promise<RelayHold | null> {
	if (isQuotaUsed) {
		// The hold stands without the new reading: the next try asks for it again.
		await ctx
			.runMutation(internal.delivery.relayPacing.refreshAccount, { providerType })
			.catch((error) => warn('relay account read could not be requested', providerType, error));
		return { hold: 'relay_quota_used', retryAfterMs: QUOTA_RETRY_AFTER_MS };
	}
	try {
		const slot = await ctx.runMutation(internal.delivery.relayPacing.takeSlot, {
			providerType,
			stream: messageType === 'campaign' ? 'campaign' : 'transactional',
		});
		if (slot.kind === 'hold') return { hold: 'relay_throttled', retryAfterMs: slot.retryAfterMs };
		if (slot.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, slot.waitMs));
	} catch (error) {
		warn('relay slot could not be taken; sending unpaced', providerType, error);
	}
	return null;
}
