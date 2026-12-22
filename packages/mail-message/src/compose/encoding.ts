/**
 * RFC 2045 body encoding: quoted-printable, 7bit/QP selection, and MIME
 * boundary generation. Pure and deterministic except for `randomBoundary`,
 * whose only impurity is `node:crypto` random bytes.
 */

import { randomBytes } from 'node:crypto';

export function randomBoundary(): string {
	// crypto-random so a hostile body cannot collide with the boundary
	return `--_owlat_${randomBytes(12).toString('hex')}`;
}

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const EQUALS = 0x3d;
const HEX = '0123456789ABCDEF';

/**
 * Quoted-printable encode per RFC 2045 §6.7.
 *
 * The input is CRLF-normalized first so that hard line breaks are preserved as
 * CRLF and any bare CR/LF the renderer produced is canonicalised. Every output
 * line is kept to at most 76 octets via soft (`=`-terminated) line breaks, which
 * also keeps us comfortably under the RFC 5322 §2.1.1 998-octet hard limit.
 */
export function quotedPrintableEncode(input: string): string {
	// Canonicalise all line endings first; each LF becomes a CRLF hard break.
	const bytes = Buffer.from(input.replace(/\r\n|\r/g, '\n'), 'utf-8');
	// At most 3 octets per input byte, and at most 5 more per soft break ('=20'
	// for a literal space, then "=\r\n") for every 71 octets of a folded line.
	const out = Buffer.allocUnsafe(bytes.length * 3 + (Math.floor((bytes.length * 3) / 71) + 1) * 5);
	let end = 0;
	let lineStart = 0;

	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i]!;
		if (b === LF) {
			out[end++] = CR;
			out[end++] = LF;
			lineStart = end;
			continue;
		}
		// Printable ASCII except '=' (0x3D) is literal. Space/tab are literal
		// unless they fall at end of line (then they must be encoded).
		const literal =
			b === SPACE || b === TAB
				? i + 1 < bytes.length && bytes[i + 1] !== LF
				: b > SPACE && b <= 0x7e && b !== EQUALS;
		// Fold into <=76-octet output lines using soft line breaks ("=\r\n"),
		// never inside an escape sequence.
		//
		// RFC 2045 §6.7 rule (3): whitespace must not appear at the end of an
		// encoded line, *including* immediately before a soft line break. A
		// whitespace-trimming relay would strip it and corrupt the body / break
		// DKIM, so a literal space or tab that ends up there is escaped.
		//
		// That grows the line by 2 octets (1 char becomes 3), so we fold at 73
		// (not 75): worst case a 73-octet line ending in a literal space becomes
		// 75 octets, then the trailing '=' brings it to exactly 76, the cap.
		if (end - lineStart + (literal ? 1 : 3) > 73) {
			const last = out[end - 1]!;
			if (last === SPACE || last === TAB) {
				out[end - 1] = EQUALS;
				out[end++] = HEX.charCodeAt(last >> 4);
				out[end++] = HEX.charCodeAt(last & 0x0f);
			}
			out[end++] = EQUALS;
			out[end++] = CR;
			out[end++] = LF;
			lineStart = end;
		}
		if (literal) {
			out[end++] = b;
		} else {
			out[end++] = EQUALS;
			out[end++] = HEX.charCodeAt(b >> 4);
			out[end++] = HEX.charCodeAt(b & 0x0f);
		}
	}
	return out.toString('latin1', 0, end);
}

/**
 * Choose a Content-Transfer-Encoding for a text body and return the encoded
 * bytes alongside the CTE token.
 *
 * - Pure-ASCII bodies whose every CRLF-delimited line is <=998 octets stay
 *   7bit (CRLF-normalized) so the common case is human-readable on the wire.
 * - Everything else (non-ASCII, or an over-long line) is quoted-printable,
 *   which guarantees <=76 octets per line and round-trips non-ASCII safely.
 *
 * 8bit is never emitted: it breaks on non-8BITMIME relays (RFC 6152) and a
 * single-line render trivially exceeds the 998-octet line cap (RFC 5322
 * §2.1.1).
 */
export function encodeTextBody(body: string): {
	cte: '7bit' | 'quoted-printable';
	encoded: string;
} {
	const normalized = body.replace(/\r\n|\r|\n/g, '\r\n');
	// eslint-disable-next-line no-control-regex -- the ASCII range starts at NUL
	const isAscii = /^[\x00-\x7F]*$/.test(normalized);
	const lineSafe = normalized
		.split('\r\n')
		.every((line) => Buffer.byteLength(line, 'utf-8') <= 998);
	if (isAscii && lineSafe) {
		return { cte: '7bit', encoded: normalized };
	}
	return { cte: 'quoted-printable', encoded: quotedPrintableEncode(body) };
}
