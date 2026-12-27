import { describe, expect, it } from 'vitest';
import {
	VERP_KEY_MIN_BYTES,
	VERP_WINDOW_MS,
	UNSUBSCRIBE_TOKEN_MAX_AGE_MS,
	buildShortVerpAddress,
	buildUnsubscribeAddress,
	buildVerpAddress,
	isUnsubscribeAddress,
	isUsableVerpKey,
	isVerpDigest,
	normalizeReturnPathDomain,
	normalizeVerpKey,
	parseVerpAddress,
	verpDigestOf,
	verifyUnsubscribeAddress,
} from '../verp';

/**
 * The VERP token core is now shared by the MTA bounce server and the Convex
 * relay adapter, so its grammar is a CROSS-PROCESS contract: a change on one
 * side that the other does not see is a silent bounce-attribution outage. These
 * fixtures pin the grammar, the MAC length, the acceptance window and the
 * unsigned compatibility form directly, rather than reaching them transitively
 * through the MTA wrapper.
 */

// Verification accepts the current window plus six prior ones, pinned as a literal.
const VERP_WINDOW_TOLERANCE = 6;

const KEY = 'k'.repeat(VERP_KEY_MIN_BYTES);
const DOMAIN = 'bounces.example.com';
const NOW = Date.UTC(2026, 6, 27, 12, 0, 0);
const ID = 'send-42@mail.example.com';
/** A campaign send's return path as `buildVerpAddress` signs it at NOW. */
const LONG_FORM_FIXTURE =
	'bounce+c2VuZF9rMTdhYmNkZWZnaGprbW5wcXJzdHZ3eHl6MDEyMzQ1Ng+occKbQoMVFo6-N@bounces.example.com';

describe('token grammar', () => {
	it('is bounce+<base64url(id)>+<mac>@<domain>', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		const match = /^bounce\+([A-Za-z0-9_-]+)\+([A-Za-z0-9_-]+)@(.+)$/.exec(address);
		expect(match).not.toBeNull();
		expect(Buffer.from(match?.[1] ?? '', 'base64url').toString('utf-8')).toBe(ID);
		expect(match?.[3]).toBe(DOMAIN);
	});

	it('carries a 14-character (84-bit) base64url MAC', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		const mac = /\+([A-Za-z0-9_-]+)@/.exec(address.slice('bounce+'.length))?.[1];
		expect(mac).toHaveLength(14);
	});

	it('never emits a character that would need quoting in an SMTP local part', () => {
		const address = buildVerpAddress('id with spaces/and+plus', DOMAIN, KEY, NOW);
		expect(address.split('@')[0]).toMatch(/^[A-Za-z0-9_+-]+$/);
	});
});

describe('address length', () => {
	it('reads nothing longer than an SMTP address, signed or not', () => {
		const longest = 'm'.repeat(200);
		expect(parseVerpAddress(buildVerpAddress(longest, 'b.example', KEY, NOW), KEY, NOW)).toBe(
			longest
		);
		const tooLong = buildVerpAddress('m'.repeat(300), 'b.example', KEY, NOW);
		expect(parseVerpAddress(tooLong, KEY, NOW)).toBeNull();
	});
});

describe('acceptance window', () => {
	it('verifies across the whole tolerance range', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		for (let day = 0; day <= VERP_WINDOW_TOLERANCE; day++) {
			expect(parseVerpAddress(address, KEY, NOW + day * VERP_WINDOW_MS)).toBe(ID);
		}
	});

	it('stops verifying one window past the tolerance', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		const beyond = NOW + (VERP_WINDOW_TOLERANCE + 1) * VERP_WINDOW_MS;
		expect(parseVerpAddress(address, KEY, beyond)).toBeNull();
	});
});

describe('forgery resistance', () => {
	it('rejects a token signed with a different key', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		expect(parseVerpAddress(address, `${KEY}x`, NOW)).toBeNull();
	});

	it('rejects an UNSIGNED token once a key is configured', () => {
		const unsigned = buildVerpAddress(ID, DOMAIN, undefined, NOW);
		// Exactly one `+`: the id separator, with no MAC after it.
		expect(unsigned.split('+')).toHaveLength(2);
		expect(parseVerpAddress(unsigned, KEY, NOW)).toBeNull();
	});

	it('rejects a tampered id — the MAC covers the encoded id', () => {
		const address = buildVerpAddress(ID, DOMAIN, KEY, NOW);
		const tampered = address.replace('bounce+', `bounce+${Buffer.from('x').toString('base64url')}`);
		expect(parseVerpAddress(tampered, KEY, NOW)).toBeNull();
	});

	it('rejects an address that is not a VERP address at all', () => {
		expect(parseVerpAddress('postmaster@example.com', KEY, NOW)).toBeNull();
		expect(parseVerpAddress('', KEY, NOW)).toBeNull();
	});
});

describe('short form', () => {
	const DOCUMENT_ID = 'k17abcdefghjkmnpqrstvwxyz0123456';
	/** The message ids the backend mints, by what it sends. */
	const IDS = {
		'campaign or transactional send': `send_${DOCUMENT_ID}`,
		'seed placement copy': `probe_${DOCUMENT_ID}`,
		'personal mail': `pb-${DOCUMENT_ID}-0`,
		'vacation reply': `pb-vac-${DOCUMENT_ID}-r`,
		forward: `pb-fwd-${DOCUMENT_ID}-t0123456789abcdef`,
		'submission with a credential': `smtp-${'0123456789abcdef'.repeat(4)}`,
		'submission from a mailbox': `pb-smtp-${DOCUMENT_ID}-${'0123456789abcdef'.repeat(4)}`,
		'id with other characters': ID,
	};
	const local = (address: string) => address.slice(0, address.lastIndexOf('@'));

	it.each(Object.entries(IDS))('fits 64 octets and verifies: %s', (_kind, id) => {
		const address = buildShortVerpAddress(id, DOMAIN, KEY, NOW);
		expect(local(address).length).toBeLessThanOrEqual(64);
		expect(local(address)).toMatch(/^bounce\+s\+[A-Za-z0-9_-]+\+[A-Za-z0-9_-]{14}$/);
		expect(parseVerpAddress(address, KEY, NOW)).toBe(verpDigestOf(id) ?? id);
	});

	// They are found without the lookup a digest needs.
	it.each([IDS['campaign or transactional send'], IDS['seed placement copy']])(
		'gives back the id of a send whose reports count: %s',
		(id) => {
			expect(parseVerpAddress(buildShortVerpAddress(id, DOMAIN, KEY, NOW), KEY, NOW)).toBe(id);
		}
	);

	it('carries the id itself up to 40 characters and a digest above', () => {
		const longest = 'a'.repeat(40);
		const parse = (id: string) =>
			parseVerpAddress(buildShortVerpAddress(id, DOMAIN, KEY, NOW), KEY, NOW);
		expect(local(buildShortVerpAddress(longest, DOMAIN, KEY, NOW))).toHaveLength(64);
		expect(parse(longest)).toBe(longest);
		expect(isVerpDigest(longest)).toBe(false);
		expect(isVerpDigest(parse(`${longest}a`) ?? '')).toBe(true);
		expect(parse(`${longest}a`)).not.toBe(parse(`${longest}b`));
	});

	it('holds the same seven days', () => {
		const address = buildShortVerpAddress(IDS['personal mail'], DOMAIN, KEY, NOW);
		const last = NOW + VERP_WINDOW_TOLERANCE * VERP_WINDOW_MS;
		expect(parseVerpAddress(address, KEY, last)).toBe(IDS['personal mail']);
		expect(parseVerpAddress(address, KEY, last + VERP_WINDOW_MS)).toBeNull();
	});

	it('rejects a changed id, another key, a missing or cut MAC, and a verifier without a key', () => {
		const address = buildShortVerpAddress(IDS['personal mail'], DOMAIN, KEY, NOW);
		const [name, form, id, mac] = local(address).split('+') as [string, string, string, string];
		const forged = [
			[name, form, `${id}1`, mac],
			[name, form, id],
			[name, form, id, mac.slice(0, 13)],
			[name, form, id, `${mac}A`],
			[name, form, 'a'.repeat(41), mac],
		].map((parts) => `${parts.join('+')}@${DOMAIN}`);
		for (const candidate of forged) expect(parseVerpAddress(candidate, KEY, NOW)).toBeNull();
		expect(parseVerpAddress(address, `${KEY}x`, NOW)).toBeNull();
		expect(parseVerpAddress(address, undefined, NOW)).toBeNull();
	});

	it('never verifies the MAC of one form as the other', () => {
		const id = 'a'.repeat(22);
		const short = buildShortVerpAddress(id, DOMAIN, KEY, NOW);
		const long = buildVerpAddress(id, DOMAIN, KEY, NOW);
		// The same signed text under the other form's grammar.
		expect(parseVerpAddress(short.replace('+s+', '+'), KEY, NOW)).toBeNull();
		expect(parseVerpAddress(long.replace('bounce+', 'bounce+s+'), KEY, NOW)).toBeNull();
	});

	it('still verifies an address stamped in the long form', () => {
		// A literal, so a change to the long form's MAC input cannot pass unseen.
		expect(parseVerpAddress(LONG_FORM_FIXTURE, KEY, NOW)).toBe(
			IDS['campaign or transactional send']
		);
	});
});

describe('unsigned compatibility form', () => {
	it('round-trips only when no key is configured on either side', () => {
		const unsigned = buildVerpAddress(ID, DOMAIN, undefined, NOW);
		expect(parseVerpAddress(unsigned, undefined, NOW)).toBe(ID);
	});
});

describe('key and domain hygiene', () => {
	it('accepts a key at the minimum length and rejects anything shorter', () => {
		expect(isUsableVerpKey('k'.repeat(VERP_KEY_MIN_BYTES))).toBe(true);
		expect(isUsableVerpKey('k'.repeat(VERP_KEY_MIN_BYTES - 1))).toBe(false);
		expect(isUsableVerpKey(undefined)).toBe(false);
		expect(isUsableVerpKey('')).toBe(false);
	});

	it('measures the key in BYTES, not characters', () => {
		// 16 astral characters = 64 UTF-8 bytes, and 8 of them = 32 bytes.
		expect(isUsableVerpKey('😀'.repeat(8))).toBe(true);
		expect(isUsableVerpKey('😀'.repeat(7))).toBe(false);
	});

	it('normalises a return-path domain to one canonical form', () => {
		expect(normalizeReturnPathDomain(' bounces.example.com. ')).toBe('bounces.example.com');
		expect(normalizeReturnPathDomain('bounces.example.com')).toBe('bounces.example.com');
		expect(normalizeReturnPathDomain('   ')).toBeUndefined();
		expect(normalizeReturnPathDomain('.')).toBeUndefined();
		expect(normalizeReturnPathDomain(undefined)).toBeUndefined();
	});
});

describe('key normalisation is ONE definition for both signers', () => {
	// The MTA reads BOUNCE_VERP_KEY and Convex reads the projected copy. If one
	// side trimmed the configured value and the other did not, the two sides
	// would sign with DIFFERENT keys and every relay-stamped token would fail
	// verification at the MTA — safely, but for an invisible reason.
	const KEY = 'k'.repeat(VERP_KEY_MIN_BYTES);
	const PADDED = ` ${KEY}\n`;
	const NOW = Date.UTC(2026, 6, 27, 12, 0, 0);

	it('trims, and treats blank as unset', () => {
		expect(normalizeVerpKey(PADDED)).toBe(KEY);
		expect(normalizeVerpKey(undefined)).toBeUndefined();
		expect(normalizeVerpKey('')).toBeUndefined();
		expect(normalizeVerpKey('   \n\t ')).toBeUndefined();
	});

	it('a padded copy of the key mints the SAME token', () => {
		expect(buildVerpAddress('mid@example.com', 'bounces.example.com', PADDED, NOW)).toBe(
			buildVerpAddress('mid@example.com', 'bounces.example.com', KEY, NOW)
		);
	});

	it('a token minted with a padded key verifies against the bare key', () => {
		const address = buildVerpAddress('mid@example.com', 'bounces.example.com', PADDED, NOW);
		expect(parseVerpAddress(address, KEY, NOW)).toBe('mid@example.com');
		expect(parseVerpAddress(address, PADDED, NOW)).toBe('mid@example.com');
	});

	it('whitespace can never pad a too-short key over the floor', () => {
		const short = 'x'.repeat(VERP_KEY_MIN_BYTES - 1);
		expect(isUsableVerpKey(short)).toBe(false);
		expect(isUsableVerpKey(` ${short} `)).toBe(false);
		expect(isUsableVerpKey(PADDED)).toBe(true);
	});
});

describe('unsubscribe address', () => {
	// A governed send's message id: `send_` and a 32-character Convex document id.
	const SEND_ID = 'k17abcdefghjkmnpqrstvwxyz0123456';
	const MESSAGE_ID = `send_${SEND_ID}`;
	const address = buildUnsubscribeAddress(MESSAGE_ID, DOMAIN, KEY, NOW)!;

	it('is unsubscribe+<send id>+<window>+<mac>@<host> and round-trips', () => {
		expect(address).toMatch(
			new RegExp(
				`^unsubscribe\\+${SEND_ID}\\+[0-9a-z]+\\+[A-Za-z0-9_-]{12}@bounces\\.example\\.com$`
			)
		);
		expect(isUnsubscribeAddress(address)).toBe(true);
		expect(verifyUnsubscribeAddress(address, KEY, NOW)).toEqual({
			kind: 'valid',
			messageId: MESSAGE_ID,
		});
	});

	it('is not minted without a key, for another kind of message id, or when it would not fit', () => {
		expect(buildUnsubscribeAddress(MESSAGE_ID, DOMAIN, undefined, NOW)).toBeNull();
		expect(buildUnsubscribeAddress('probe_k17abc', DOMAIN, KEY, NOW)).toBeNull();
		expect(buildUnsubscribeAddress('send_Not-A-Convex-Id', DOMAIN, KEY, NOW)).toBeNull();
		expect(buildUnsubscribeAddress(`send_${'a'.repeat(40)}`, DOMAIN, KEY, NOW)).toBeNull();
	});

	it('rejects a forged MAC, a tampered id and another key', () => {
		const [local, host] = address.split('@') as [string, string];
		const parts = local.split('+');
		const forged = `${parts.slice(0, 3).join('+')}+AAAAAAAAAAAA@${host}`;
		const tampered = `unsubscribe+${SEND_ID.replace('k', 'm')}+${parts[2]}+${parts[3]}@${host}`;
		expect(verifyUnsubscribeAddress(forged, KEY, NOW)).toEqual({ kind: 'invalid' });
		expect(verifyUnsubscribeAddress(tampered, KEY, NOW)).toEqual({ kind: 'invalid' });
		expect(verifyUnsubscribeAddress(address, 'x'.repeat(VERP_KEY_MIN_BYTES), NOW)).toEqual({
			kind: 'invalid',
		});
	});

	it.each([
		['long', buildVerpAddress],
		['short', buildShortVerpAddress],
	])('never verifies a %s bounce MAC as an unsubscribe MAC', (_form, build) => {
		const bounce = build(SEND_ID, DOMAIN, KEY, NOW);
		const mac = bounce.split('@')[0]!.split('+').at(-1)!.slice(0, 12);
		const window = Math.floor(NOW / VERP_WINDOW_MS).toString(36);
		expect(
			verifyUnsubscribeAddress(`unsubscribe+${SEND_ID}+${window}+${mac}@${DOMAIN}`, KEY, NOW)
		).toEqual({ kind: 'invalid' });
	});

	it('lives as long as the HTTPS one-click token', () => {
		expect(
			verifyUnsubscribeAddress(address, KEY, NOW + UNSUBSCRIBE_TOKEN_MAX_AGE_MS - VERP_WINDOW_MS)
				.kind
		).toBe('valid');
		expect(
			verifyUnsubscribeAddress(address, KEY, NOW + UNSUBSCRIBE_TOKEN_MAX_AGE_MS + VERP_WINDOW_MS)
		).toEqual({ kind: 'expired' });
	});

	it('rejects a token dated more than a day ahead', () => {
		const future = buildUnsubscribeAddress(MESSAGE_ID, DOMAIN, KEY, NOW + 2 * VERP_WINDOW_MS)!;
		expect(verifyUnsubscribeAddress(future, KEY, NOW)).toEqual({ kind: 'invalid' });
	});
});
