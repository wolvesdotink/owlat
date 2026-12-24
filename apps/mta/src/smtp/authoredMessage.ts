/**
 * The trust checks on a message the MTA sends as its author wrote it.
 *
 * The bytes go out unchanged, so what the composer guarantees by construction
 * has to be read off the header here: whose name the message carries, and that
 * it does not name its Bcc recipients.
 */

import { domainToASCII } from 'node:url';
import { parseMessage } from '@owlat/mail-message';
import { headerBytesToText } from '@owlat/mail-message/parse/headers';
import { dmarcFromIdentity } from '../inbound/parsedAddress.js';

/** Largest header block of an authored message. */
export const MAX_AUTHORED_HEADER_BYTES = 256 * 1024;

export type AuthoredHeader =
	| { ok: true; fromAddress: string }
	| { ok: false; error: 'header_too_large' | 'invalid_from' | 'has_bcc' };

export const AUTHORED_HEADER_ERRORS: Record<
	Extract<AuthoredHeader, { ok: false }>['error'],
	string
> = {
	header_too_large: 'The message header is missing or too large',
	invalid_from: 'The message must have exactly one valid From address',
	has_bcc: 'The message must not contain a Bcc header',
};

/**
 * Whether two addresses are the same mailbox. A header writes an
 * internationalized domain in its ASCII form, a request may carry the other.
 */
export function isSameMailbox(a: string, b: string): boolean {
	const canonical = (address: string) => {
		const at = address.lastIndexOf('@');
		const domain = address.slice(at + 1);
		return `${address.slice(0, at)}@${domainToASCII(domain) || domain}`.toLowerCase();
	};
	return canonical(a) === canonical(b);
}

/** Read the header of a message from its first bytes; the body may be cut off. */
export function readAuthoredHeader(prefix: Buffer): AuthoredHeader {
	const binary = prefix.subarray(0, MAX_AUTHORED_HEADER_BYTES).toString('latin1');
	const end = /\r?\n\r?\n/.exec(binary)?.index;
	if (end === undefined) return { ok: false, error: 'header_too_large' };
	const header = parseMessage(binary.slice(0, end));
	const mailbox = Array.isArray(header.from) ? undefined : header.from?.value[0]?.address;
	// The raw values are bytes, the parsed address is text (RFC 6532 allows UTF-8).
	const rawFrom = header.rawFrom.map(headerBytesToText);
	if (!mailbox || dmarcFromIdentity(header.from, rawFrom).invalid) {
		return { ok: false, error: 'invalid_from' };
	}
	if (header.headerCounts.has('bcc') || header.headerCounts.has('resent-bcc')) {
		return { ok: false, error: 'has_bcc' };
	}
	return { ok: true, fromAddress: mailbox };
}
