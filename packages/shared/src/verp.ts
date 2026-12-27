/**
 * VERP (Variable Envelope Return-Path) token core — ONE scheme, two callers.
 *
 * The encoding, the BATV-style truncated HMAC and the coarse time window all
 * shipped inside the MTA (`apps/mta/src/bounce/verp.ts`). The relay arm of the
 * transport comparison now has to stamp the SAME envelope sender so a bounce
 * that a third-party relay generates still reaches our own bounce server and
 * attributes to the same send the direct-MX path would have attributed it to.
 *
 * Two implementations of one token grammar would be a silent attribution
 * outage the first time either side changed, so the core lives here and both
 * the MTA and the Convex relay adapter call it. The MTA wrapper keeps the
 * env/clock defaults it always had; Convex passes its key explicitly (direct
 * `process.env` reads are blocked outside `lib/env.ts`).
 *
 * Two signed forms, both verified by `parseVerpAddress`:
 *   bounce+{base64url(messageId)}+{hmac}   relay sends (`buildVerpAddress`)
 *   bounce+s+{messageId}+{hmac}            MTA sends (`buildShortVerpAddress`)
 *   hmac = base64url( HMAC-SHA256(label || text || ':' || window, key) )[:MAC_LEN]
 *
 * The first form is longer than the 64 octets RFC 5321 allows a local part once
 * the id is a real one. Relay sends keep it because the MTA verifies what Convex
 * signs, and an MTA that is one release behind reads no other form.
 *
 * This module is PURE: no env reads, no ambient clock. Key and `now` are
 * parameters.
 */

import { createHash, createHmac } from 'node:crypto';
import { constantTimeEqual } from './constantTimeEqual';
import {
	normalizeReturnPathDomain,
	normalizeVerpKey,
	UNSUBSCRIBE_TOKEN_MAX_AGE_MS,
} from './verpNormalize';

// Re-exported so every existing `@owlat/shared/verp` import site keeps working
// while the crypto-free definitions stay out of the browser bundle's graph.
export { normalizeReturnPathDomain, normalizeVerpKey, UNSUBSCRIBE_TOKEN_MAX_AGE_MS };

/** Length (chars) of the base64url-encoded truncated HMAC carried in the token. */
const VERP_MAC_B64URL_LEN = 14; // ~84 bits

/** Window granularity: one bucket per day. */
export const VERP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How many *past* windows verification accepts in addition to the current one.
 * 6 prior days + today ≈ 7-day acceptance, covering the RFC 5321 §4.5.4.1
 * retry horizon plus clock skew / late forwards.
 */
const VERP_WINDOW_TOLERANCE = 6;

/**
 * RFC 5321 §4.5.3.1: 64 octets of local part, the `@` and 255 of domain. A
 * bounce address may spend more than 64 on its local part, but not more in all.
 */
export const MAX_ADDRESS_LENGTH = 320;

/** Local-part prefix every VERP address carries. */
const VERP_LOCAL_PART_PREFIX = 'bounce';

/**
 * Minimum signing-key length. The MTA rejects anything shorter at startup
 * (`apps/mta/src/config.ts`), so a shorter key on the Convex side would mint
 * tokens the MTA can never verify — the same floor has to hold on both sides.
 */
export const VERP_KEY_MIN_BYTES = 32;

/**
 * Is this a key both sides will accept? A short/typo'd copy is not.
 *
 * Measured AFTER {@link normalizeVerpKey}, so surrounding whitespace can never
 * pad a too-short key over the floor on one side of the wire.
 */
export function isUsableVerpKey(key: string | undefined): key is string {
	const normalized = normalizeVerpKey(key);
	return normalized !== undefined && Buffer.byteLength(normalized, 'utf8') >= VERP_KEY_MIN_BYTES;
}

/** Current coarse time bucket (UTC day number). */
function verpWindow(now: number): number {
	return Math.floor(now / VERP_WINDOW_MS);
}

/**
 * Truncated, base64url-encoded MAC over `encodedId || ':' || window`. Signing
 * the *already base64url-encoded* id keeps the MAC input free of `@`/`+`/`=`
 * so the token grammar stays unambiguous.
 */
export function computeSignedTokenMac(
	label: string,
	encodedId: string,
	window: number,
	key: string
): string {
	return createHmac('sha256', key)
		.update(`${label}${encodedId}:${window}`)
		.digest('base64url')
		.slice(0, VERP_MAC_B64URL_LEN);
}

/**
 * The bounce family's MAC: the labelled primitive with an EMPTY label.
 *
 * Empty by construction — the shipped bounce tokens were signed over
 * `{encodedId}:{window}` with no prefix, and changing it would invalidate every
 * token already in flight. The complaint family carries a non-empty label,
 * which is what keeps the two un-replayable against each other.
 */
function computeVerpMac(encodedId: string, window: number, key: string): string {
	return computeSignedTokenMac('', encodedId, window, key);
}

/** Constant-time string compare that never throws on length mismatch. */
export function signedTokenMacsEqual(a: string, b: string): boolean {
	return constantTimeEqual(a, b);
}

/**
 * Build a VERP return-path address encoding `messageId`.
 *
 * A key produces the production HMAC token; omitting it produces the legacy
 * unsigned form, which exists only for isolated compatibility tests (both
 * production callers require a key).
 */
export function buildVerpAddress(
	messageId: string,
	returnPathDomain: string,
	rawKey: string | undefined,
	now: number
): string {
	// Normalise HERE as well as at the config seams: this is the one place both
	// sides' HMAC input is assembled, so it is the one place that can guarantee
	// a whitespace-padded copy of the same secret signs identically.
	const key = normalizeVerpKey(rawKey);
	const encoded = Buffer.from(messageId).toString('base64url');
	if (!key) {
		return `${VERP_LOCAL_PART_PREFIX}+${encoded}@${returnPathDomain}`;
	}
	const mac = computeVerpMac(encoded, verpWindow(now), key);
	return `${VERP_LOCAL_PART_PREFIX}+${encoded}+${mac}@${returnPathDomain}`;
}

/** RFC 5321 §4.5.3.1.1. */
const LOCAL_PART_MAX_OCTETS = 64;

/** Domain separator: a short token never verifies as any other kind of token. */
const SHORT_FORM_LABEL = 'bounce-id:';

/** Characters a short address has left for the message id. */
const SHORT_FORM_ID_MAX =
	LOCAL_PART_MAX_OCTETS - `${VERP_LOCAL_PART_PREFIX}+s++`.length - VERP_MAC_B64URL_LEN;

const SHORT_FORM = new RegExp(
	`^${VERP_LOCAL_PART_PREFIX}\\+s\\+([A-Za-z0-9_-]{1,${SHORT_FORM_ID_MAX}})\\+([A-Za-z0-9_-]{${VERP_MAC_B64URL_LEN}})@`
);

/** Whether `parseVerpAddress` returned a digest, which names no message by itself. */
export function isVerpDigest(parsed: string): boolean {
	return /^digest-[A-Za-z0-9_-]{22}$/.test(parsed);
}

/**
 * The digest a short address carries in place of `messageId`, or `null` when it
 * carries the id itself. The sender stores the id under the digest before the
 * message leaves; nothing else can turn it back.
 */
export function verpDigestOf(messageId: string): string | null {
	const fits = messageId.length <= SHORT_FORM_ID_MAX && /^[A-Za-z0-9_-]+$/.test(messageId);
	if (fits && !isVerpDigest(messageId)) return null;
	const digest = createHash('sha256').update(messageId).digest('base64url');
	return `digest-${digest.slice(0, 22)}`;
}

/**
 * Build a VERP return-path address whose local part fits 64 octets for every
 * message id. Without a key it is the unsigned form of {@link buildVerpAddress}.
 *
 * An id that does not fit or holds other characters comes back from
 * `parseVerpAddress` as its {@link verpDigestOf}. The caller has to look up the
 * id before it acts on the report: the digest is not a message id.
 */
export function buildShortVerpAddress(
	messageId: string,
	returnPathDomain: string,
	rawKey: string | undefined,
	now: number
): string {
	const key = normalizeVerpKey(rawKey);
	if (!key) return buildVerpAddress(messageId, returnPathDomain, undefined, now);
	const id = verpDigestOf(messageId) ?? messageId;
	const mac = computeSignedTokenMac(SHORT_FORM_LABEL, id, verpWindow(now), key);
	return `${VERP_LOCAL_PART_PREFIX}+s+${id}+${mac}@${returnPathDomain}`;
}

/** Whether `mac` signs `text` under `label` in one of the accepted windows. */
function isInAcceptedWindow(
	label: string,
	text: string,
	mac: string,
	key: string,
	now: number
): boolean {
	const base = verpWindow(now);
	for (let i = 0; i <= VERP_WINDOW_TOLERANCE; i++) {
		if (signedTokenMacsEqual(computeSignedTokenMac(label, text, base - i, key), mac)) return true;
	}
	return false;
}

/**
 * Parse a VERP address back to its message id, or `null` when the address is
 * not a VERP address, is unsigned while a key is configured, was tampered
 * with, or its MAC falls outside the accepted window range. `null` means the
 * report is unattributable and MUST NOT suppress a recipient. An address that
 * carries a digest gives the digest ({@link isVerpDigest}).
 */
export function parseVerpAddress(
	address: string,
	rawKey: string | undefined,
	now: number
): string | null {
	// A report names whatever address its sender wrote, and each accepted window
	// signs it again.
	if (address.length > MAX_ADDRESS_LENGTH) return null;
	const key = normalizeVerpKey(rawKey);

	const short = SHORT_FORM.exec(address);
	if (short?.[1] && short[2]) {
		return key && isInAcceptedWindow(SHORT_FORM_LABEL, short[1], short[2], key, now)
			? short[1]
			: null;
	}

	// Grammar: bounce+<encodedId>[+<mac>]@… — `+` separates id and mac, so the
	// encodedId capture must be `+`-free; the mac (when present) follows it.
	const match = address.match(/^bounce\+([A-Za-z0-9_-]+)(?:\+([A-Za-z0-9_-]+))?@/);
	if (!match?.[1]) return null;

	const encodedId = match[1];
	const presentedMac = match[2];

	if (key) {
		// A token with no MAC carries no proof of origin → reject. Any tamper of
		// the id changes the MAC input, so a tampered id fails here too.
		if (!presentedMac) return null;
		if (!isInAcceptedWindow('', encodedId, presentedMac, key, now)) return null;
	}

	try {
		const decoded = Buffer.from(encodedId, 'base64url').toString('utf-8');
		return decoded.length > 0 ? decoded : null;
	} catch {
		return null;
	}
}

// ─── Unsubscribe by mail ───────────────────────────────────────────────────

/**
 * Local-part prefix of the RFC 2369 `mailto:` unsubscribe target.
 *
 * Grammar: unsubscribe+{send id}+{window base36}+{hmac}@{host}
 *
 * The address must fit RFC 5321's 64-octet local part: a mail client or
 * gateway that enforces the limit would never send the request. So it carries
 * the bare Convex document id of a governed send (the message id is
 * `send_{id}`, `delivery/governedDispatch.ts`) rather than an encoding of the
 * whole message id, and a 12-character MAC. A message id of any other shape, or
 * one too long to fit, gets no address. Unlike the bounce and complaint tokens
 * the window is carried in the token, so verifying one costs a single HMAC
 * however old it is: this address lives as long as the HTTPS one-click link
 * beside it, not a week.
 */
const UNSUBSCRIBE_LOCAL_PART_PREFIX = 'unsubscribe+';

/** The message-id prefix of a governed send; the token carries what follows it. */
const UNSUBSCRIBE_MESSAGE_ID_PREFIX = 'send_';

/** ~72 bits; shorter than the bounce MAC so a production send id fits. */
const UNSUBSCRIBE_MAC_LENGTH = 12;

/** Domain separator: an unsubscribe token never verifies as a bounce or complaint token. */
const UNSUBSCRIBE_MAC_LABEL = 'unsub:';

/** One window of clock skew between the signer and the verifier. */
const UNSUBSCRIBE_FUTURE_WINDOWS = 1;

function unsubscribeMac(sendId: string, window: number, key: string): string {
	return computeSignedTokenMac(UNSUBSCRIBE_MAC_LABEL, sendId, window, key).slice(
		0,
		UNSUBSCRIBE_MAC_LENGTH
	);
}

/** Is this recipient an unsubscribe address (signed or not)? */
export function isUnsubscribeAddress(address: string): boolean {
	return address.startsWith(UNSUBSCRIBE_LOCAL_PART_PREFIX);
}

/**
 * Build the signed unsubscribe address for `messageId`, or null without a
 * usable key, for a message id that is not a governed send's, or when the
 * address would not fit the local-part limit.
 */
export function buildUnsubscribeAddress(
	messageId: string,
	host: string,
	rawKey: string | undefined,
	now: number
): string | null {
	const key = normalizeVerpKey(rawKey);
	if (!key || !messageId.startsWith(UNSUBSCRIBE_MESSAGE_ID_PREFIX)) return null;
	const sendId = messageId.slice(UNSUBSCRIBE_MESSAGE_ID_PREFIX.length);
	if (!/^[0-9a-z]+$/.test(sendId)) return null;
	const window = verpWindow(now);
	const local = `${UNSUBSCRIBE_LOCAL_PART_PREFIX}${sendId}+${window.toString(36)}+${unsubscribeMac(sendId, window, key)}`;
	return local.length <= LOCAL_PART_MAX_OCTETS ? `${local}@${host}` : null;
}

export type UnsubscribeAddressVerdict =
	| { kind: 'valid'; messageId: string }
	| { kind: 'expired' }
	| { kind: 'invalid' };

/**
 * Verify an unsubscribe address. `expired` is only ever said of a token this
 * key signed; anything else that fails is `invalid`.
 */
export function verifyUnsubscribeAddress(
	address: string,
	rawKey: string | undefined,
	now: number
): UnsubscribeAddressVerdict {
	const key = normalizeVerpKey(rawKey);
	const match = address.match(
		/^unsubscribe\+([0-9a-z]{1,64})\+([0-9a-z]{1,8})\+([A-Za-z0-9_-]{12})@/
	);
	if (!key || !match?.[1] || !match[2] || !match[3]) return { kind: 'invalid' };
	const [, sendId, windowText, presentedMac] = match;
	const window = parseInt(windowText, 36);
	if (!Number.isSafeInteger(window)) return { kind: 'invalid' };
	if (!signedTokenMacsEqual(unsubscribeMac(sendId, window, key), presentedMac)) {
		return { kind: 'invalid' };
	}
	const age = verpWindow(now) - window;
	if (age < -UNSUBSCRIBE_FUTURE_WINDOWS) return { kind: 'invalid' };
	if (age * VERP_WINDOW_MS > UNSUBSCRIBE_TOKEN_MAX_AGE_MS) return { kind: 'expired' };
	return { kind: 'valid', messageId: `${UNSUBSCRIBE_MESSAGE_ID_PREFIX}${sendId}` };
}

/**
 * Reserved local-part prefix for a return-path capability probe.
 *
 * The probe addresses a message to a never-provisioned mailbox at OUR OWN
 * return-path domain: our MX rejects it, the relay generates the DSN, and that
 * DSN can only reach us if the relay kept the VERP envelope sender we set.
 *
 * The convention is reserved EXPLICITLY — the MTA's recipient gate refuses it
 * before any mailbox or route lookup — rather than relying on "no mailbox
 * exists at that address". An operator who later adds a catch-all route at the
 * bounce domain would otherwise silence every probe: no DSN would ever be
 * generated, every probe would age out, and EVERY relay would grade unsupported
 * forever with nothing to diagnose.
 */
const RETURN_PATH_PROBE_LOCAL_PART_PREFIX = 'return-path-probe-';

/** The recipient one return-path capability probe is addressed to. */
export function returnPathProbeRecipient(probeId: string, returnPathDomain: string): string {
	return `${RETURN_PATH_PROBE_LOCAL_PART_PREFIX}${probeId}@${returnPathDomain}`;
}

/**
 * Is this RCPT TO one of our reserved return-path probes? Compared
 * case-insensitively on both halves: the local part is an opaque probe id (not
 * a signed token, unlike `bounce+…`), so case-folding it changes nothing that
 * matters, and refusing a case-folded copy would leak a probe into the mailbox
 * lookup this rule exists to bypass.
 */
export function isReturnPathProbeRecipient(
	address: string,
	returnPathDomain: string | undefined
): boolean {
	const domain = normalizeReturnPathDomain(returnPathDomain)?.toLowerCase();
	if (!domain) return false;
	const normalized = address.trim().toLowerCase();
	const at = normalized.lastIndexOf('@');
	if (at < 0 || normalized.slice(at + 1) !== domain) return false;
	const local = normalized.slice(0, at);
	return (
		local.startsWith(RETURN_PATH_PROBE_LOCAL_PART_PREFIX) &&
		local.length > RETURN_PATH_PROBE_LOCAL_PART_PREFIX.length
	);
}
