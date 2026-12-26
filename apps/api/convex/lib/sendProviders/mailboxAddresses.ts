/**
 * Internationalized addresses on the way to a relay API. The adapters that write
 * their own MIME get the same from the composer.
 */

import { idnNormalizeAddress, messageRequiresEai } from '@owlat/mail-message/compose/headers';
import { EmailErrorCode, type EmailSendAttempt } from './errors';
import type { EmailSendParams } from './types';

type Addresses = Pick<EmailSendParams, 'from' | 'to' | 'replyTo'>;

/** The addresses with their domains in punycode, the only form every relay takes. */
export function withAsciiDomains(params: Addresses): Addresses {
	return {
		from: idnNormalizeAddress(params.from),
		to: idnNormalizeAddress(params.to),
		...(params.replyTo ? { replyTo: idnNormalizeAddress(params.replyTo) } : {}),
	};
}

/**
 * The refusal for a relay without SMTPUTF8 when an address has non-ASCII
 * characters before the @, or `undefined`. The relay's own answer for such an
 * address reads like a malformed one ("Local address contains control or
 * whitespace" from SES).
 */
export function refuseNonAsciiMailbox(
	relay: string,
	params: Addresses
): EmailSendAttempt | undefined {
	const { from, to, replyTo } = withAsciiDomains(params);
	if (!messageRequiresEai([from, to, ...(replyTo ? [replyTo] : [])])) return undefined;
	return {
		success: false,
		errorMessage: `${relay} cannot send a message with an address that has non-ASCII characters before the @`,
		errorCode: EmailErrorCode.SMTPUTF8_UNSUPPORTED,
	};
}
