/**
 * What a bounce or terminal failure of an automatic forward means for the
 * mailbox that forwarded: `mail/forwardBounce.ts` files a notice there.
 */

import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { InboundEventOf } from './types';

type ForwardFailureEvent = InboundEventOf<'email.bounced'> | InboundEventOf<'email.failed'>;

/** A report that a relay on the way still tries, first in the text of a DSN. */
const STILL_TRYING = /^[ \t]*Action:[ \t]*delayed\b/im;

/**
 * Only a hard bounce says that the message did not arrive. A soft one can also
 * be a full mailbox or an automatic answer sent to the return path.
 */
function failureOf(e: ForwardFailureEvent) {
	if (e.kind === 'email.bounced') {
		return {
			reason: e.bounceType === 'hard' ? ('bounced' as const) : ('uncertain' as const),
			detail: e.bounceMessage,
		};
	}
	if (e.errorCode === 'RECIPIENT_SUPPRESSED') return { reason: 'suppressed' as const };
	const isAmbiguous = e.errorCode === 'ambiguous_post_data';
	return {
		reason: isAmbiguous ? ('uncertain' as const) : ('bounced' as const),
		detail: e.errorMessage,
	};
}

/** Throws when the notice could not be filed, so that the MTA reports it again. */
export async function dispatchForwardFailure(
	ctx: ActionCtx,
	e: ForwardFailureEvent
): Promise<void> {
	const { reason, detail } = failureOf(e);
	if (e.kind === 'email.bounced' && reason === 'uncertain' && STILL_TRYING.test(detail ?? '')) {
		return;
	}
	await ctx.runAction(internal.mail.forwardBounce.report, {
		providerMessageId: e.providerMessageId,
		reason,
		...(detail ? { detail } : {}),
	});
}
