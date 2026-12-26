/**
 * Outbound DKIM signing over composed message bytes (RFC 6376 / 8463 / 8601).
 *
 * `signMessage(raw, key)` produces a hardened `DKIM-Signature` and PREPENDS it
 * to the message, returning the signed wire bytes. It is the in-house
 * replacement for the MTA's `mailauth`-based signer (`apps/mta/src/smtp/dkim.ts`)
 * — same defense-in-depth posture, byte-for-byte the same output — but built on
 * the ONE shared canonicalizer instead of `mailauth`'s internals.
 *
 * ## The two hardening measures (vs a stock DKIM signer)
 *
 *   1. **Oversigning From/Subject/To** (RFC 6376 §8.15, M3AAWG). Each of these
 *      headers is listed in `h=` one MORE time than it occurs, so the extra slot
 *      is a "null" header a verifier treats as empty. An attacker who prepends a
 *      SECOND `From:` (the one a DMARC-aware verifier / MUA actually evaluates)
 *      after we sign then breaks the signature — the classic header-injection /
 *      "replay with a forged From" attack is closed.
 *
 *   2. **`t=` signature timestamp** (RFC 6376 §3.5): records when the signature
 *      was created so verifiers can reason about freshness / replay windows;
 *      many large receivers expect it. No `x=` (expiry) — an outbound MTA has no
 *      basis to expire its own signatures, and an absent `x=` is unambiguously
 *      "no expiry" (vs. a wrong `x=` that strands mail).
 *
 * ## One canon (U4)
 *
 * EVERY byte of canonicalization — relaxed body hashing, relaxed header
 * canonicalization, and blanking the signature's own `b=` before hashing —
 * comes from `@owlat/mail-canon`, the single dependency-free canonicalizer the
 * inbound `verifyDkim` also consumes (via `@owlat/mail-auth`'s `./canon`
 * re-export). Signer and verifier therefore canonicalize
 * by construction the same way: what we sign is exactly what a receiver (and our
 * own `verifyDkim`) recomputes. There is NO second canonicalization here.
 *
 * Header-block splitting comes from the same leaf (`splitRawHeaderBlock` /
 * `parseRawHeaderFields`), so the signer finds the same header section and the
 * same fields as `verifyDkim`: the section ends at whichever of CRLFCRLF or LFLF
 * comes first, and only SP/HTAB continue a field. For the CRLF messages our
 * composer emits, that yields the same fields as `mailauth`'s `parseHeaders`.
 * The header-instance ordering and `DKIM-Signature` line formatting below are
 * message ASSEMBLY, not canonicalization; they mirror `mailauth`'s
 * `formatSignatureHeaderLine` / `libmime.foldLines` exactly so the emitted
 * signature is byte-identical to the MTA signer's, pinned by the bit-for-bit
 * vector in `__tests__/dkim.test.ts`.
 *
 * Pure by construction: the only runtime imports are `node:crypto` and the
 * dependency-free `@owlat/mail-canon` leaf, so this module stays Convex-`'use
 * node'` safe (locked decision W1 / U4). The leaf (rather than
 * `@owlat/mail-auth` directly) also keeps the package graph acyclic —
 * `mail-auth → shared → mail-message` would otherwise close a build cycle.
 */

import {
	createHash,
	createPrivateKey,
	createSign,
	sign as cryptoSign,
	type KeyObject,
} from 'node:crypto';
import {
	canonicalizeBodyRelaxed,
	canonicalizeHeaderField,
	parseRawHeaderFields,
	splitRawHeaderBlock,
	stripSignatureValue,
	type RawHeaderField,
} from '@owlat/mail-canon';
import { SIGNED_HEADERS } from './signedHeaders';

/** The two DKIM signing algorithms this signer emits (RFC 8301, RFC 8463). */
export type DkimSigningAlgorithm = 'rsa-sha256' | 'ed25519-sha256';

/** Resolved per-domain signing material (shape shared with the MTA signer). */
export interface DkimSigningKey {
	readonly domainName: string;
	readonly keySelector: string;
	/** PEM private key: PKCS#1 or PKCS#8 RSA, or PKCS#8 Ed25519. */
	readonly privateKey: string;
	/** Defaults to `rsa-sha256`, so every RSA caller keeps its exact bytes. */
	readonly algorithm?: DkimSigningAlgorithm;
}

// The signed-header contract lives in `./signedHeaders.ts` — a crypto-free
// module the Convex isolate side can import — and is re-exported here so
// every existing consumer of the signer keeps its import path.
export { SIGNED_HEADERS } from './signedHeaders';

/**
 * Headers we OVERSIGN: each gets one extra slot in `h=` beyond its occurrences
 * in the message, so an instance added after signing breaks the signature. A
 * header that is absent when signing and not listed can be added to a replayed
 * copy freely (RFC 6376 §5.4, §8.15), so every header a replay could use to
 * change the message's meaning is here: who it is from and who answers it
 * (From, Reply-To, and a Sender it carries, see {@link isOversigned}), who it
 * went to (To, Cc), what it says and when (Subject, Date), which message and
 * conversation it is (Message-ID, In-Reply-To, References), and where the
 * unsubscribe it carries lands (the RFC 8058 pair, see
 * {@link UNSUBSCRIBE_HEADERS}). BOTH CFBL fields join them because RFC 9477
 * defines no tiebreak between duplicate CFBL fields: oversigning turns an added
 * second instance into a signature failure instead of an ambiguity a report
 * generator resolves in the attacker's favour. The argument applies equally to `cfbl-feedback-id`, which
 * §4.2 asks the report generator to copy into the report's `Feedback-ID` field
 * and which is the second authenticated attribution path.
 *
 * Headers that relays and mailing lists add in transit (Received, Return-Path,
 * ARC-*, Authentication-Results, X-*) are never listed, or a forwarded copy
 * would fail. Feedback-ID, List-Id and Auto-Submitted are signed when present
 * but not oversigned for the same reason: a mailing list adds its own List-Id
 * and a forwarding mail service its own Feedback-ID, above ours or to a message
 * that had none. The message then still verifies, and the signature covers only
 * our own copy. (M3AAWG oversigning.)
 */
const OVERSIGNED_HEADERS: readonly string[] = [
	'from',
	'sender',
	'reply-to',
	'subject',
	'date',
	'message-id',
	'in-reply-to',
	'references',
	'to',
	'cc',
	'list-unsubscribe',
	'list-unsubscribe-post',
	'cfbl-address',
	'cfbl-feedback-id',
];

/**
 * Oversigned only when the message carries at least one of the two. RFC 8058 §4
 * needs both covered, and with both slots a replay can add neither a second link
 * nor a one-click field to a message that offers only a plain link.
 *
 * A message without them gets no slot, because mailing lists add
 * List-Unsubscribe to every post. With a slot, a personal message posted to a
 * list that changes nothing else would fail our signature, and with it DMARC.
 * The cost is that a replayed copy of such a message can carry a foreign
 * unsubscribe link. Our signature does not vouch for that link, though a replayer
 * can cover it with a signature of their own. The signed content stays ours.
 */
const UNSUBSCRIBE_HEADERS: readonly string[] = ['list-unsubscribe', 'list-unsubscribe-post'];

/**
 * Whether a header of {@link OVERSIGNED_HEADERS} gets its extra slot in a message
 * with the `present` fields.
 *
 * A Sender gets one only beside our own, so that no second one can be added. A
 * message without a Sender leaves it open, because a mailing list may name itself
 * there and would otherwise break our signature. The cost is that a replayed copy
 * can carry a foreign Sender, which some mail apps show as "on behalf of". From
 * stays protected, and DMARC looks at From alone.
 */
function isOversigned(name: string, present: ReadonlyMap<string, unknown>): boolean {
	if (name === 'sender') return present.has('sender');
	if (UNSUBSCRIBE_HEADERS.includes(name)) {
		return UNSUBSCRIBE_HEADERS.some((header) => present.has(header));
	}
	return true;
}

/**
 * RFC 6376 §3.5 tag ordering for a `DKIM-Signature`. Mirrors `mailauth`'s
 * `keyOrderingDKIM` so the emitted tag sequence is byte-identical.
 */
const DKIM_KEY_ORDERING: readonly string[] = [
	'v',
	'a',
	'c',
	'd',
	'h',
	'i',
	'l',
	'q',
	's',
	't',
	'x',
	'z',
	'bh',
	'b',
];

/**
 * Fold a header line onto 76-octet physical lines at existing whitespace.
 * Faithful port of `libmime.foldLines` (afterSpace = false) so the emitted
 * `DKIM-Signature` wraps byte-identically to the MTA signer's output.
 */
function foldLines(str: string, lineLength = 76): string {
	let pos = 0;
	const len = str.length;
	let result = '';

	while (pos < len) {
		let line = str.slice(pos, pos + lineLength);
		if (line.length < lineLength) {
			result += line;
			break;
		}

		const newline = line.match(/^[^\n\r]*(?:\r?\n|\r)/)?.[0];
		if (newline !== undefined) {
			result += newline;
			pos += newline.length;
			continue;
		}

		const trailingWsp = line.match(/(\s+)[^\s]*$/)?.[0];
		if (trailingWsp !== undefined && trailingWsp.length < line.length) {
			line = line.slice(0, line.length - trailingWsp.length);
		} else {
			const nextToken = str.slice(pos + line.length).match(/^[^\s]+(\s*)/);
			const token = nextToken?.[0];
			if (token !== undefined) {
				const ws = nextToken?.[1] ?? '';
				line = line + token.slice(0, token.length - ws.length);
			}
		}

		result += line;
		pos += line.length;
		if (pos < len) {
			result += '\r\n';
		}
	}

	return result;
}

/**
 * Format a `DKIM-Signature:` header line from tag values. Mirrors `mailauth`'s
 * `formatSignatureHeaderLine('DKIM', …)`: fills the `v=1` / `q=dns/txt`
 * defaults, orders tags by {@link DKIM_KEY_ORDERING}, folds the base64 `b=`
 * value on 75-octet boundaries, then wraps the whole line via {@link foldLines}.
 *
 * `d=`/`s=` are emitted verbatim: Owlat's DKIM signing domains and selectors are
 * configured as ASCII A-labels (envelope domains are already IDN-punycoded at
 * composition, W6), so no U-label → A-label conversion is needed and none is
 * done — keeping this module free of a `punycode` dependency (W1).
 */
function formatDkimSignatureLine(values: Record<string, string | number>, folded: boolean): string {
	const merged: Record<string, string | number> = { v: 1, q: 'dns/txt', ...values };
	const body = Object.keys(merged)
		.filter((key) => merged[key] !== undefined && DKIM_KEY_ORDERING.includes(key))
		.sort((a, b) => DKIM_KEY_ORDERING.indexOf(a) - DKIM_KEY_ORDERING.indexOf(b))
		.map((key) => {
			// `key` survived the `merged[key] !== undefined` filter above, so the
			// lookup is always defined here.
			const val = String(merged[key]);
			if (key === 'b' && folded && val) {
				// Fold the signature value on 75-char boundaries (mailauth parity).
				return `${key}=${val}`.replace(/.{75}/g, '$& ').trim();
			}
			return `${key}=${val}`;
		})
		.join('; ');

	const header = `DKIM-Signature: ${body}`;
	return folded ? foldLines(header) : header;
}

/** Signing keys kept parsed; a sender rarely signs for more domains at once. */
const MAX_PARSED_KEYS = 256;

/**
 * Parsed private keys by PEM, least recently used first. OpenSSL works out an
 * RSA key's signing state on its first use, which costs about half as much as the
 * signature, and keeps it on the parsed key: handing it the PEM each time pays
 * that for every message.
 */
const parsedKeys = new Map<string, KeyObject>();

/** The parsed form of `pem`. Throws when it is not a usable private key. */
function parsedPrivateKey(pem: string): KeyObject {
	const parsed = parsedKeys.get(pem) ?? createPrivateKey(pem);
	parsedKeys.delete(pem);
	parsedKeys.set(pem, parsed);
	if (parsedKeys.size > MAX_PARSED_KEYS) {
		parsedKeys.delete(parsedKeys.keys().next().value!);
	}
	return parsed;
}

/**
 * Produce a hardened `DKIM-Signature:` header line (no trailing CRLF) for the
 * given raw RFC822 message. Oversigns {@link OVERSIGNED_HEADERS} and stamps `t=`.
 *
 * Throws if signing fails (e.g. an unusable private key) so the caller can fail
 * closed / fall back rather than ship a corrupt header — this pure module does
 * no logging; error handling belongs to the call site.
 */
export function buildDkimSignatureLine(
	raw: Buffer,
	key: DkimSigningKey,
	signTimeMs: number = Date.now()
): string {
	// Header section and fields via the ONE shared splitter the verifier uses.
	const { headerBlock, bodyOffset } = splitRawHeaderBlock(raw.toString('binary'));
	const bodyBuf = raw.subarray(bodyOffset);

	// Relaxed body hash via the ONE shared canonicalizer (U4).
	const bodyHash = createHash('sha256').update(canonicalizeBodyRelaxed(bodyBuf)).digest('base64');

	const parsed = parseRawHeaderFields(headerBlock);

	// Group header instances by lowercased name, BOTTOM-to-top order. RFC 6376
	// §5.4.2: when a header appears in `h=`, the verifier consumes message
	// instances from the bottom up; we consume in that same order.
	const byName = new Map<string, RawHeaderField[]>();
	for (let i = parsed.length - 1; i >= 0; i--) {
		const h = parsed[i];
		if (!h) continue;
		const arr = byName.get(h.name);
		if (arr) arr.push(h);
		else byName.set(h.name, [h]);
	}

	const consumed = new Map<string, number>();
	const takeNext = (name: string): RawHeaderField | undefined => {
		const arr = byName.get(name);
		const used = consumed.get(name) ?? 0;
		consumed.set(name, used + 1);
		return arr ? arr[used] : undefined;
	};

	const hKeys: string[] = [];
	const canonChunks: Buffer[] = [];

	// Relaxed canonicalization of a single header field, CRLF-terminated (U4).
	const canonHeaderLine = (field: RawHeaderField): Buffer =>
		Buffer.from(`${canonicalizeHeaderField(field.raw, 'relaxed')}\r\n`, 'binary');

	// First the normally-signed headers that are present.
	for (const name of SIGNED_HEADERS) {
		if (!byName.has(name)) continue;
		const inst = takeNext(name);
		if (!inst) continue;
		hKeys.push(inst.casedName);
		canonChunks.push(canonHeaderLine(inst));
	}

	// Then the oversign slots: list the name again. If a further instance exists
	// it is canonicalized; otherwise the slot is a "null" header (nothing
	// appended), the RFC 6376 §5.4 oversign that breaks any LATER-added instance.
	for (const name of OVERSIGNED_HEADERS) {
		if (!isOversigned(name, byName)) continue;
		const inst = takeNext(name);
		hKeys.push(name);
		if (inst) canonChunks.push(canonHeaderLine(inst));
	}

	const algorithm = key.algorithm ?? 'rsa-sha256';
	const tags: Record<string, string | number> = {
		a: algorithm,
		c: 'relaxed/relaxed',
		s: key.keySelector,
		d: key.domainName,
		h: hKeys.join(':'),
		bh: bodyHash,
		t: Math.floor(signTimeMs / 1000),
	};

	// Canonicalize the DKIM-Signature header itself with an empty b= and sign over
	// (signed headers + that line), per RFC 6376 §3.7. Build the line once with a
	// placeholder b, canonicalize it relaxed, then blank b= via the shared canon
	// helper — the same dance mailauth's own signer does.
	const placeholderLine = formatDkimSignatureLine({ b: 'a'.repeat(73), ...tags }, true);
	const dkimCanon = stripSignatureValue(canonicalizeHeaderField(placeholderLine, 'relaxed'));
	canonChunks.push(Buffer.from(dkimCanon, 'binary'));

	const headerHashInput = Buffer.concat(canonChunks);
	const privateKey = parsedPrivateKey(key.privateKey);
	// RFC 8463 §3: Ed25519 signs the SHA-256 digest of the header hash input
	// (PureEdDSA over the hash), not the input itself. `createSign` cannot do
	// Ed25519, so that branch goes through the one-shot `sign(null, …)`.
	const signature =
		algorithm === 'ed25519-sha256'
			? cryptoSign(
					null,
					createHash('sha256').update(headerHashInput).digest(),
					privateKey
				).toString('base64')
			: createSign('RSA-SHA256').update(headerHashInput).sign(privateKey, 'base64');

	return formatDkimSignatureLine({ b: signature, ...tags }, true);
}

/**
 * Sign `raw` and return the signed wire bytes: a hardened `DKIM-Signature`
 * (oversigned headers, `t=`, relaxed/relaxed) PREPENDED to the message.
 *
 * The prepended header is byte-identical to the MTA signer's output for the same
 * inputs and verifies pass under both `mailauth` and our own `verifyDkim`.
 * Throws on signing failure (see {@link buildDkimSignatureLine}).
 */
export function signMessage(
	raw: Buffer,
	key: DkimSigningKey,
	signTimeMs: number = Date.now()
): Buffer {
	const sigLine = buildDkimSignatureLine(raw, key, signTimeMs);
	return Buffer.concat([Buffer.from(`${sigLine}\r\n`, 'utf8'), raw]);
}

/**
 * Sign `raw` once per key and prepend every signature, in the order given.
 *
 * Each signature is built from the same unsigned bytes. `SIGNED_HEADERS` never
 * lists `dkim-signature`, so no signature covers another and each verifies on
 * its own: a receiver that does not know one algorithm ignores that signature
 * and evaluates the rest (RFC 6376 §6.1, RFC 8463 §4). The first key's line is
 * the topmost header, so callers put the key that must always verify (RSA)
 * first. Throws on the first key that fails; a caller that treats a later key
 * as optional signs it separately (see {@link buildDkimSignatureLine}).
 */
export function signMessageWithKeys(
	raw: Buffer,
	keys: readonly DkimSigningKey[],
	signTimeMs: number = Date.now()
): Buffer {
	const lines = keys.map((key) => `${buildDkimSignatureLine(raw, key, signTimeMs)}\r\n`);
	return Buffer.concat([Buffer.from(lines.join(''), 'utf8'), raw]);
}
