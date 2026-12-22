/**
 * BODY section/partial parsing + slicing for FETCH.
 *
 * Pure functions over the requested item token and the message's raw
 * RFC822 bytes. Co-located with the FETCH module because it is the only
 * consumer. Covers the RFC 3501 §6.4.5 forms the server supports:
 *
 *   - `BODY[]`            — the whole message
 *   - `BODY[HEADER]`      — the header block (up to and including the
 *                           blank line that terminates the headers)
 *   - `BODY[TEXT]`        — the body that follows the header block
 *   - `BODY[<n.m>]`       — one MIME part's body (`bodyParts.ts`)
 *   - `BODY[<n.m>.MIME]`  — that part's header block
 *   - `BODY[<n.m>.HEADER]`, `BODY[<n.m>.TEXT]` — the header block and the
 *                           text of the message a `message/rfc822` part holds
 *   - `RFC822`            — alias for `BODY[]` (and sets \Seen like a
 *                           non-PEEK BODY[])
 *   - `RFC822.HEADER`     — alias for `BODY.PEEK[HEADER]`
 *   - `RFC822.TEXT`       — alias for `BODY[TEXT]`
 *
 * Each form may be requested with the `.PEEK` modifier (`BODY.PEEK[...]`)
 * which suppresses the implicit \Seen, and with a partial
 * `<offset.length>` suffix which returns at most `length` octets starting
 * at `offset`. The response key echoes the requested section (without the
 * `.PEEK`, per §7.4.2) and, for a partial, the origin octet.
 */

import { findBodyPart, splitHeaderText } from './bodyParts.js';

export interface BodySectionRequest {
	/** The section spec as it should appear in the response key, e.g. ''
	 *  for BODY[], 'HEADER', 'TEXT', '1.2'. Always upper-cased. */
	readonly section: string;
	/** True for BODY.PEEK[...] / RFC822.HEADER — do not set \Seen. */
	readonly peek: boolean;
	/** Partial <offset.length>, if requested. */
	readonly partial?: { readonly offset: number; readonly length: number };
	/** The original RFC822* alias, so the response can echo it verbatim
	 *  instead of the BODY[...] form. undefined for BODY[...] requests. */
	readonly rfc822Alias?: 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT';
}

const BODY_RE = /^BODY(\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/;

/**
 * Parse a single FETCH item into a BODY section request, or null if the
 * item is not a body-bearing item this module handles. The caller has
 * already upper-cased the token.
 */
export function parseBodySectionItem(item: string): BodySectionRequest | null {
	if (item === 'RFC822') return { section: '', peek: false, rfc822Alias: 'RFC822' };
	if (item === 'RFC822.HEADER') {
		return { section: 'HEADER', peek: true, rfc822Alias: 'RFC822.HEADER' };
	}
	if (item === 'RFC822.TEXT') {
		return { section: 'TEXT', peek: false, rfc822Alias: 'RFC822.TEXT' };
	}

	const m = BODY_RE.exec(item);
	if (!m) return null;
	const peek = m[1] === '.PEEK';
	const section = m[2] ?? '';
	const partial =
		m[3] !== undefined && m[4] !== undefined
			? { offset: parseInt(m[3], 10), length: parseInt(m[4], 10) }
			: undefined;
	return { section, peek, partial };
}

/** Resolve the section octets (before any partial slicing) for a request. */
export function sectionBytes(req: BodySectionRequest, raw: Buffer): Buffer {
	switch (req.section) {
		case '':
			return raw;
		case 'HEADER':
			return splitHeaderText(raw).header;
		case 'TEXT':
			return splitHeaderText(raw).text;
		default:
			return partBytes(req.section, raw);
	}
}

const PART_RE = /^(\d+(?:\.\d+)*)(?:\.(HEADER|TEXT|MIME))?$/;

/** A section that starts with a part number; empty when it names no part. */
function partBytes(section: string, raw: Buffer): Buffer {
	const m = PART_RE.exec(section);
	const part = m && findBodyPart(raw, m[1]!.split('.').map(Number));
	if (!part) return Buffer.alloc(0);
	if (m[2] === undefined) return part.body;
	if (m[2] === 'MIME') return part.header;
	if (!part.isMessage) return Buffer.alloc(0);
	const { header, text } = splitHeaderText(part.body);
	return m[2] === 'HEADER' ? header : text;
}

/**
 * Whether the partial requests in `requests` run up to the end of their
 * sections: a client reading `raw` in chunks has now asked for the last one.
 */
export function partialsReachEnd(requests: readonly BodySectionRequest[], raw: Buffer): boolean {
	return requests.every(
		(req) =>
			!req.partial || req.partial.offset + req.partial.length >= sectionBytes(req, raw).length
	);
}

/**
 * The response key + literal header and the literal octets for a BODY
 * section request, as two Buffers: e.g. `BODY[HEADER] {17}\r\n` and the 17
 * header octets. The octets are a view into `raw` (no copy), so a caller
 * assembling a whole FETCH response copies the body exactly once.
 *
 * The declared `{N}` is the EXACT byte length of the sliced section (RFC
 * 3501 §4.3) — for any 8-bit/UTF-8/emoji body a UTF-16 code-unit count
 * would under-declare the octets and desync the client's literal framing,
 * corrupting every following response. The literal header is pure ASCII;
 * the body octets are passed through verbatim.
 */
export function bodySectionParts(req: BodySectionRequest, raw: Buffer): [Buffer, Buffer] {
	let bytes = sectionBytes(req, raw);
	let originOctet: number | undefined;
	if (req.partial) {
		originOctet = req.partial.offset;
		bytes = bytes.subarray(req.partial.offset, req.partial.offset + req.partial.length);
	}

	const responsePrefix =
		req.rfc822Alias ?? `BODY[${req.section}]${originOctet !== undefined ? `<${originOctet}>` : ''}`;
	return [Buffer.from(`${responsePrefix} {${bytes.length}}\r\n`, 'ascii'), bytes];
}

/**
 * {@link bodySectionParts} joined into one Buffer, e.g. the octets for
 * `BODY[HEADER] {17}\r\n...` or `BODY[]<0> {5}\r\nHello`.
 */
export function formatBodySection(req: BodySectionRequest, raw: Buffer): Buffer {
	return Buffer.concat(bodySectionParts(req, raw));
}
