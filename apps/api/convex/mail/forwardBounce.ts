'use node';

/** Tells a mailbox that a forward the MTA had taken did not arrive. */

import { v } from 'convex/values';
import { forwardedMessageIdOf } from '@owlat/shared/forwardMessageId';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { internalAction } from '../_generated/server';
import { internal } from '../_generated/api';
import { logEvent } from '../lib/runtimeLog';
import { forwardMessageId } from './forwardDelivery';
import { fileForwardFailure } from './forwardFailureFiling';

/** Longest remote answer a notice quotes. */
const MAX_DETAIL_CHARS = 300;

/** What the mail system said, on one line. */
function oneLine(detail: string): string {
	const line = detail.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
	const chars = [...line];
	return chars.length > MAX_DETAIL_CHARS ? `${chars.slice(0, MAX_DETAIL_CHARS).join('')}…` : line;
}

/**
 * File the notice about a forward that failed after the MTA took it. The id
 * holds only a hash of the target, so it is compared with the addresses the
 * mailbox forwards to. An address the owner has removed since gets no notice,
 * and neither does a message they have deleted.
 */
export const report = internalAction({
	args: {
		providerMessageId: v.string(),
		reason: v.union(v.literal('bounced'), v.literal('uncertain'), v.literal('suppressed')),
		detail: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<void> => {
		const messageId = forwardedMessageIdOf(args.providerMessageId);
		if (!messageId) return;
		const forwarded = await ctx.runQuery(internal.mail.forwardFailure.loadForwarded, {
			messageId,
		});
		const target = forwarded?.targets.find(
			(address) => forwardMessageId(messageId, address) === args.providerMessageId
		);
		logEvent(
			'postbox.forward.bounced',
			{
				messageId: args.providerMessageId,
				outcome: target ? args.reason : 'no_longer_applies',
				detail: target ? { target: redactEmailAddress(target) } : {},
			},
			'warn'
		);
		if (!forwarded || !target) return;
		const { targets: _targets, ...failure } = forwarded;
		await fileForwardFailure(ctx, {
			...failure,
			target,
			reason: args.reason,
			...(args.detail ? { detail: oneLine(args.detail) } : {}),
		});
	},
});
