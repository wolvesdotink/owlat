/**
 * Address strings on the way to a relay API. The adapters that write their own
 * MIME get the same from the composer.
 */

import { idnNormalizeAddress, messageRequiresEai } from '@owlat/mail-message/compose/idn';
import { quoteDisplayName } from '@owlat/mail-message/compose/phrase';
import { EmailErrorCode, type EmailSendAttempt } from './errors';
import type { EmailSendParams } from './types';

type Addresses = Pick<EmailSendParams, 'from' | 'to' | 'replyTo'>;

const relayAddress = (address: string): string => quoteDisplayName(idnNormalizeAddress(address));

/**
 * The addresses in the one form every relay reads the same way: domains in
 * punycode, and a display name quoted where a comma in it would otherwise make
 * two addresses of one.
 */
export function relayAddresses(params: Addresses): Addresses {
	return {
		from: relayAddress(params.from),
		to: relayAddress(params.to),
		...(params.replyTo ? { replyTo: relayAddress(params.replyTo) } : {}),
	};
}

/**
 * The refusal for a relay without SMTPUTF8 when one of `addresses` has non-ASCII
 * characters before the @, or `undefined`. The relay's own answer for such an
 * address reads like a malformed one ("Local address contains control or
 * whitespace" from SES).
 */
export function refuseNonAsciiMailbox(
	relay: string,
	{ from, to, replyTo }: Partial<Addresses>
): EmailSendAttempt | undefined {
	const given = [from, to, replyTo].filter((address) => address !== undefined);
	if (!messageRequiresEai(given.map(idnNormalizeAddress))) return undefined;
	return {
		success: false,
		errorMessage: `${relay} cannot send a message with an address that has non-ASCII characters before the @`,
		errorCode: EmailErrorCode.SMTPUTF8_UNSUPPORTED,
	};
}
