import { isAscii } from 'node:buffer';
import type { EnvelopeOptions } from './envelope';

// eslint-disable-next-line no-control-regex -- the ASCII range starts at NUL
const NON_ASCII = /[^\x00-\x7F]/;

/**
 * Does this envelope carry a non-ASCII (RFC 6531 EAI) address — a return path or
 * recipient with ANY non-ASCII byte, whether in the local-part OR the domain? Such
 * an address can only cross the wire over an `SMTPUTF8` transaction, so it is the
 * fail-closed gate: if the server did not advertise SMTPUTF8, `sendEnvelope`
 * refuses rather than emitting raw UTF-8 with no keyword (an RFC 6531 violation and
 * a mojibake/misdelivery vector against a non-SMTPUTF8 peer).
 *
 * The check spans the WHOLE address on purpose. A non-ASCII local-part has no ASCII
 * downgrade at all; a non-ASCII (U-label) domain has a lossless punycode downgrade,
 * but this package does NOT perform that downgrade — so a domain still carrying
 * U-labels when it reaches the client genuinely needs SMTPUTF8, and keying only on
 * the local-part would fail OPEN (write the raw UTF-8 domain with no keyword). An
 * already-punycoded domain is pure ASCII (`xn--…`), so it never trips this and keeps
 * sending normally.
 *
 * The message header counts too (RFC 6531 §3.2): the copy for an ASCII recipient
 * may name an internationalized mailbox in To, Cc or Reply-To. The body does not,
 * because it declares its own encoding.
 */
export function envelopeRequiresSmtpUtf8(options: EnvelopeOptions): boolean {
	return hasNonAsciiAddress(options) || hasNonAsciiHeader(options.data);
}

export function hasNonAsciiAddress(options: EnvelopeOptions): boolean {
	return NON_ASCII.test(options.from) || options.to.some((recipient) => NON_ASCII.test(recipient));
}

/** Whether the message header, up to its first blank line, holds a non-ASCII byte. */
function hasNonAsciiHeader(data: Buffer | string): boolean {
	// The body writer accepts bare LF line ends, so the blank line may be one too.
	const ends = [data.indexOf('\r\n\r\n'), data.indexOf('\n\n')].filter((at) => at !== -1);
	const end = ends.length === 0 ? data.length : Math.min(...ends);
	return typeof data === 'string'
		? NON_ASCII.test(data.slice(0, end))
		: !isAscii(data.subarray(0, end));
}
