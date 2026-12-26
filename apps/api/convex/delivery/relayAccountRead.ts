'use node';

/**
 * Ask a send provider what its account may send. Scheduled by `relayPacing.ts`
 * while mail goes out. A key without the right to ask is a normal setup: the
 * account is then paced only by what an operator entered.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction } from '../_generated/server';
import { logWarn } from '../lib/runtimeLog';
import { isSendProviderKind } from '../lib/sendProviders/catalog';
import { defaultSendTransportId, resolveSendTransport } from '../lib/sendProviders/transports';
import { providerFor } from '../lib/sendProviders';
import type { AccountLimitsReading } from '../lib/sendProviders/types';

export const read = internalAction({
	args: { providerType: v.string() },
	handler: async (ctx, { providerType }): Promise<null> => {
		if (!isSendProviderKind(providerType)) return null;
		let reading: AccountLimitsReading | null = null;
		try {
			const provider = providerFor(providerType);
			if ('readAccountLimits' in provider && provider.readAccountLimits) {
				reading = await provider.readAccountLimits(
					resolveSendTransport(defaultSendTransportId(providerType))
				);
			}
		} catch (error) {
			logWarn('relay account limits could not be read', {
				providerType,
				error: error instanceof Error ? error.name : 'unknown',
			});
		}
		await ctx.runMutation(internal.delivery.relayPacing.recordAccountRead, {
			providerType,
			reading,
		});
		return null;
	},
});
