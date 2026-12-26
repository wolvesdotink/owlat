/**
 * What a bounce or terminal failure means for a message that has no recipient
 * row to move: an automatic forward, or mail submitted from a mail app.
 * `mail/forwardBounce.ts` files a notice in the mailbox it left from.
 */

import { forwardedMessageIdOf } from '@owlat/shared/forwardMessageId';
import { submittingMailboxOf } from '@owlat/shared/submittedMessageId';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { InboundEventOf } from './types';

type FailureEvent = InboundEventOf<'email.bounced'> | InboundEventOf<'email.failed'>;

export function isAnsweredWithNotice(providerMessageId: string): boolean {
	return (
		forwardedMessageIdOf(providerMessageId) !== null ||
		submittingMailboxOf(providerMessageId) !== null
	);
}

/**
 * The MTA reports a bounce of these messages only once delivery has finally
 * failed. A soft one is about a temporary problem that did not pass in time.
 */
function failureOf(e: FailureEvent) {
	if (e.kind === 'email.bounced') return { reason: 'bounced' as const, detail: e.bounceMessage };
	if (e.errorCode === 'RECIPIENT_SUPPRESSED') return { reason: 'suppressed' as const };
	const isAmbiguous = e.errorCode === 'ambiguous_post_data';
	return {
		reason: isAmbiguous ? ('uncertain' as const) : ('bounced' as const),
		detail: e.errorMessage,
	};
}

/** Throws when the notice could not be filed, so that the MTA reports it again. */
export async function dispatchFailureNotice(ctx: ActionCtx, e: FailureEvent): Promise<void> {
	const { reason, detail } = failureOf(e);
	await ctx.runAction(internal.mail.forwardBounce.report, {
		providerMessageId: e.providerMessageId,
		reason,
		...(detail ? { detail } : {}),
		...(e.recipient ? { recipient: e.recipient } : {}),
	});
}
