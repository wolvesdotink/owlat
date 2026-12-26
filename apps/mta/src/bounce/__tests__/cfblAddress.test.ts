/**
 * P2-7 (b) — CFBL signature verification.
 *
 * The `CFBL-Address` header publishes a complaint handle to the whole internet
 * and the resulting reports move a control loop. The signature is the entire
 * defence against a third party spraying forged complaints at a chosen send, so
 * this suite is exhaustive about REJECTION: forged, tampered, unsigned,
 * cross-protocol-replayed, expired, and key-rotated tokens must all fail, and
 * every failure must be a RETURNED, COUNTABLE reason — never a thrown error and
 * never an attribution.
 *
 * The clock and the key are parameters, so nothing here depends on wall time or
 * on the environment.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import type * as CryptoModule from 'crypto';

/**
 * Count every HMAC the module under test computes. Verification probes a range
 * of time windows, so its COST is a security property (a junk-report flood must
 * not become a CPU amplifier) and the only way to pin a cost is to count.
 */
const { hmacCalls } = vi.hoisted(() => ({ hmacCalls: { count: 0 } }));

vi.mock('crypto', async (importOriginal) => {
	const actual = await importOriginal<typeof CryptoModule>();
	return {
		...actual,
		default: actual,
		createHmac: (...args: Parameters<typeof actual.createHmac>) => {
			hmacCalls.count += 1;
			return actual.createHmac(...args);
		},
	};
});

import {
	ACCEPTED_PAST_WINDOWS,
	MAX_HMACS_PER_TOKEN_PARSE,
	buildCfblAddress,
	buildCfblHeaders,
	buildCfblToken,
	isCfblSigningEnabled,
	parseCfblAddress,
	parseCfblToken,
} from '../cfblAddress.js';
import {
	MAX_FEEDBACK_TOKEN_ACCEPTANCE_SECONDS,
	SIGNED_TOKEN_FUTURE_WINDOWS,
	SIGNED_TOKEN_WINDOW_MS,
	computeSignedTokenMac,
} from '../signedToken.js';
import { buildVerpAddress as buildRelayVerpAddress, verpDigestOf } from '@owlat/shared/verp';
import { buildVerpAddress, parseVerpAddress } from '../verp.js';

const KEY = 'cfbl-signature-test-key';
const OTHER_KEY = 'a-different-secret';
const HOST = 'bounces.example.com';
const DAY = 24 * 60 * 60 * 1000;
// A fixed instant well inside a UTC day so ±1 window arithmetic is unambiguous.
const NOW = Date.UTC(2026, 6, 27, 12, 0, 0);

/** The base64url address, which carried every id before the short form. */
function longAddress(messageId: string, now = NOW): string {
	const encoded = Buffer.from(messageId).toString('base64url');
	const mac = computeSignedTokenMac('cfbl:', encoded, Math.floor(now / DAY), KEY);
	return `fbl+${encoded}+${mac}@${HOST}`;
}

afterEach(() => {
	delete process.env['BOUNCE_VERP_KEY'];
});

describe('P2-7 (b) — CFBL signature', () => {
	describe('happy path', () => {
		it('round-trips a signed address back to the message id', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW);
			expect(address).toMatch(/^fbl\+s\+send_abc123\+[A-Za-z0-9_-]{14}@bounces\.example\.com$/);
			expect(parseCfblAddress(address!, KEY, NOW)).toEqual({ ok: true, messageId: 'send_abc123' });
		});

		it('verifies across the whole acceptance horizon and one future window', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			for (const offset of [-1, 0, 1, 7, ACCEPTED_PAST_WINDOWS]) {
				expect(parseCfblAddress(address, KEY, NOW + offset * DAY)).toEqual({
					ok: true,
					messageId: 'send_abc123',
				});
			}
		});

		it('verifies regardless of the host the report arrived at (per-domain return paths)', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			const rehosted = address.replace(HOST, 'bounce.acme.com');
			expect(parseCfblAddress(rehosted, KEY, NOW)).toEqual({ ok: true, messageId: 'send_abc123' });
		});
	});

	describe('length', () => {
		it.each([
			['a send', `send_${'k1'.repeat(16)}`],
			['personal mail', `pb-${'k1'.repeat(16)}-12`],
			['mail from a mail app', `pb-smtp-${'k1'.repeat(16)}-${'0a'.repeat(32)}`],
			['an id with characters an address cannot hold', '<a:b@example.com>'],
		])('keeps the local part of %s within the 64 octets of RFC 5321', (_kind, messageId) => {
			const address = buildCfblAddress(messageId, HOST, KEY, NOW)!;
			expect(address.indexOf('@')).toBeLessThanOrEqual(64);
			// The digest stands for the id the MTA stored before the message left.
			expect(parseCfblAddress(address, KEY, NOW)).toEqual({
				ok: true,
				messageId: verpDigestOf(messageId) ?? messageId,
			});
		});
	});

	describe('the long form, which mail already delivered carries', () => {
		it('verifies for as long as the short form', () => {
			for (const offset of [-1, 0, ACCEPTED_PAST_WINDOWS]) {
				expect(parseCfblAddress(longAddress('send_abc123'), KEY, NOW + offset * DAY)).toEqual({
					ok: true,
					messageId: 'send_abc123',
				});
			}
			expect(
				parseCfblAddress(longAddress('send_abc123'), KEY, NOW + (ACCEPTED_PAST_WINDOWS + 1) * DAY)
			).toEqual({ ok: false, reason: 'expired' });
		});

		it('does not lend its MAC to the short form, or the other way round', () => {
			const asShort = longAddress('send_abc123').replace('fbl+', 'fbl+s+');
			const asLong = buildCfblAddress('send_abc123', HOST, KEY, NOW)!.replace('fbl+s+', 'fbl+');
			for (const address of [asShort, asLong]) {
				expect(parseCfblAddress(address, KEY, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
			}
		});
	});

	describe('rejection — counted, never thrown', () => {
		const cases: ReadonlyArray<{ name: string; address: string; reason: string }> = [
			{
				name: 'a hand-built unsigned address',
				address: `fbl+${Buffer.from('send_abc123').toString('base64url')}@${HOST}`,
				reason: 'unsigned',
			},
			{
				name: 'a hand-built unsigned short address',
				address: `fbl+s+send_abc123@${HOST}`,
				reason: 'unsigned',
			},
			{
				name: 'a wholly fabricated MAC',
				address: `fbl+${Buffer.from('send_abc123').toString('base64url')}+AAAAAAAAAAAAAA@${HOST}`,
				reason: 'bad_signature',
			},
			{
				name: 'a fabricated MAC on an id too long for a short address',
				address: `fbl+s+${'a'.repeat(60)}+AAAAAAAAAAAAAA@${HOST}`,
				reason: 'bad_signature',
			},
			{
				name: 'not a CFBL address at all',
				address: `postmaster@${HOST}`,
				reason: 'not_cfbl',
			},
			{
				name: 'an oversized address',
				address: `fbl+${'A'.repeat(400)}+AAAAAAAAAAAAAA@${HOST}`,
				reason: 'oversized',
			},
		];

		it.each(cases.map(({ name, address, reason }) => [name, reason, address] as const))(
			'rejects %s with reason "%s"',
			(_name, reason, address) => {
				expect(() => parseCfblAddress(address, KEY, NOW)).not.toThrow();
				expect(parseCfblAddress(address, KEY, NOW)).toEqual({ ok: false, reason });
			}
		);

		it('rejects a TAMPERED payload — the MAC covers the encoded id', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			// Swap the victim's message id in, keep the attacker's captured MAC.
			const forged = address.replace('send_abc123', 'send_victim9');

			expect(parseCfblAddress(forged, KEY, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
		});

		it('rejects a TAMPERED MAC (single-character flip)', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			const flipped =
				address.slice(0, address.indexOf('@') - 1) +
				(address.charAt(address.indexOf('@') - 1) === 'A' ? 'B' : 'A') +
				address.slice(address.indexOf('@'));

			expect(parseCfblAddress(flipped, KEY, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
		});

		it('rejects a token signed with a different key (key rotation / foreign signer)', () => {
			const address = buildCfblAddress('send_abc123', HOST, OTHER_KEY, NOW)!;
			expect(parseCfblAddress(address, KEY, NOW)).toEqual({
				ok: false,
				reason: 'bad_signature',
			});
		});

		it('degrades an ancient token past the expiry probe horizon to bad_signature, not a throw', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			expect(parseCfblAddress(address, KEY, NOW + 400 * DAY)).toEqual({
				ok: false,
				reason: 'bad_signature',
			});
		});

		it('rejects everything when no key is configured (unverifiable, not trusted)', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;
			expect(parseCfblAddress(address, '', NOW)).toEqual({ ok: false, reason: 'unverifiable' });
		});
	});

	describe('cross-protocol replay — the MAC is domain-separated from VERP', () => {
		it('a captured VERP bounce token cannot be replayed as a CFBL token', () => {
			// Both carry exactly the text they signed, so only the MAC label tells them apart.
			for (const asCfbl of [
				buildVerpAddress('send_abc123', HOST, KEY, NOW).replace('bounce+', 'fbl+'),
				buildVerpAddress('send_abc123', HOST, KEY, NOW).replace('bounce+s+', 'fbl+'),
				buildRelayVerpAddress('send_abc123', HOST, KEY, NOW).replace('bounce+', 'fbl+s+'),
				buildRelayVerpAddress('send_abc123', HOST, KEY, NOW).replace('bounce+', 'fbl+'),
			]) {
				expect(parseCfblAddress(asCfbl, KEY, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
			}
		});

		it('a captured CFBL token cannot be replayed as a VERP bounce token', () => {
			for (const cfbl of [
				buildCfblAddress('send_abc123', HOST, KEY, NOW)!,
				longAddress('send_abc123'),
			]) {
				for (const prefix of ['bounce+', 'bounce+s+']) {
					const asBounce = cfbl.replace(/^fbl\+(?:s\+)?/, prefix);
					expect(parseVerpAddress(asBounce, KEY, NOW)).toBeNull();
				}
			}
		});
	});

	describe('emission is refused rather than degraded', () => {
		it('builds nothing without a signing key', () => {
			expect(isCfblSigningEnabled('')).toBe(false);
			expect(buildCfblToken('send_abc123', '', NOW)).toBeNull();
			expect(buildCfblAddress('send_abc123', HOST, '', NOW)).toBeNull();
			expect(
				buildCfblHeaders({
					messageId: 'send_abc123',
					cfblHost: HOST,
					fromDomain: HOST,
					key: '',
					now: NOW,
					dkimSigned: true,
				})
			).toEqual({ outcome: 'no_key', headers: {} });
		});

		it('builds nothing for an empty or implausibly long message id', () => {
			expect(buildCfblAddress('', HOST, KEY, NOW)).toBeNull();
			expect(buildCfblAddress('m'.repeat(201), HOST, KEY, NOW)).toBeNull();
		});

		it('builds nothing without a return-path host', () => {
			expect(buildCfblAddress('send_abc123', '', KEY, NOW)).toBeNull();
		});

		it('falls back to BOUNCE_VERP_KEY when no explicit key is passed', () => {
			process.env['BOUNCE_VERP_KEY'] = KEY;
			expect(isCfblSigningEnabled()).toBe(true);
			const address = buildCfblAddress('send_abc123', HOST, undefined, NOW)!;
			expect(parseCfblAddress(address, undefined, NOW)).toEqual({
				ok: true,
				messageId: 'send_abc123',
			});
		});
	});

	describe('verification cost is BOUNDED (the CPU-amplifier defence)', () => {
		/** The oldest window verification will probe at all, in whole days back. */
		const oldestProbedWindow = MAX_HMACS_PER_TOKEN_PARSE - SIGNED_TOKEN_FUTURE_WINDOWS - 1;

		it('costs exactly MAX_HMACS_PER_TOKEN_PARSE on a maximally-old token', () => {
			// The worst case for a token we really signed: it matches only on the
			// very last window the expiry probe reaches, so every probe runs.
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW - oldestProbedWindow * DAY)!;

			hmacCalls.count = 0;
			expect(parseCfblAddress(address, KEY, NOW)).toEqual({ ok: false, reason: 'expired' });

			// Not "at most": the constant must be the ACTUAL bound, or its docstring
			// is describing a cost nobody measured.
			expect(hmacCalls.count).toBe(MAX_HMACS_PER_TOKEN_PARSE);
		});

		it('a forged MAC cannot cost more than the same bound', () => {
			const forged = `fbl+${Buffer.from('send_abc123').toString('base64url')}+AAAAAAAAAAAAAA@${HOST}`;

			hmacCalls.count = 0;
			expect(parseCfblAddress(forged, KEY, NOW)).toEqual({ ok: false, reason: 'bad_signature' });

			// A flood of junk is the reachable case: an attacker picks the MAC, so
			// this is the cost they can force per report.
			expect(hmacCalls.count).toBe(MAX_HMACS_PER_TOKEN_PARSE);
		});

		it('a current-window token costs one HMAC — the probe is lazy, not eager', () => {
			const address = buildCfblAddress('send_abc123', HOST, KEY, NOW)!;

			hmacCalls.count = 0;
			expect(parseCfblAddress(address, KEY, NOW)).toEqual({ ok: true, messageId: 'send_abc123' });

			// Windows are probed newest-first from the future skew window, so a
			// legitimate fresh report costs two, not ninety-two.
			expect(hmacCalls.count).toBe(SIGNED_TOKEN_FUTURE_WINDOWS + 1);
		});
	});

	describe('the acceptance horizon derives a WHOLE count of day windows', () => {
		it('never accepts a token older than the shared horizon in signedToken.ts', () => {
			// today + past windows + the skew window must fit inside the one constant
			// that the dedup and provenance retentions are also derived from.
			const spanDays = 1 + ACCEPTED_PAST_WINDOWS + SIGNED_TOKEN_FUTURE_WINDOWS;
			const horizonDays = MAX_FEEDBACK_TOKEN_ACCEPTANCE_SECONDS / (SIGNED_TOKEN_WINDOW_MS / 1000);
			expect(spanDays).toBeLessThanOrEqual(horizonDays);
		});
	});

	describe('token form (the CFBL-Feedback-ID carrier)', () => {
		it('verifies the bare token exactly as it verifies inside an address', () => {
			const token = buildCfblToken('send_abc123', KEY, NOW)!;
			expect(parseCfblToken(token, KEY, NOW)).toEqual({ ok: true, messageId: 'send_abc123' });
			expect(parseCfblAddress(`fbl+${token}@${HOST}`, KEY, NOW)).toEqual({
				ok: true,
				messageId: 'send_abc123',
			});
		});

		it('rejects a non-token value (Gmail Feedback-ID) as simply not-CFBL', () => {
			expect(parseCfblToken('campaign:cmp1:topic:abc12', KEY, NOW)).toEqual({
				ok: false,
				reason: 'not_cfbl',
			});
		});
	});
});
