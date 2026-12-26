import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import {
	constantTimeEqual,
	bytesToHex,
	clampToleranceSeconds,
	hmacSignature,
	hmacSha256Hex,
	hmacSha256Base64,
	hmacSha1Base64,
	isUnixSecondsTimestamp,
	isWithinTimestampTolerance,
} from '../security';

describe('constantTimeEqual', () => {
	it('returns false for strings of equal length that differ', () => {
		expect(constantTimeEqual('abc', 'abd')).toBe(false);
		// differ only in the first character
		expect(constantTimeEqual('Xbc', 'abc')).toBe(false);
		// differ only in the last character
		expect(constantTimeEqual('abc', 'abC')).toBe(false);
	});
});

describe('bytesToHex', () => {
	it('returns an empty string for empty input', () => {
		expect(bytesToHex(new Uint8Array([]).buffer)).toBe('');
	});
});

describe('hmacSha256Hex', () => {
	const secret = 'topsecret';
	const data = 'hello world';

	it('matches a known precomputed vector', async () => {
		await expect(hmacSha256Hex(secret, data)).resolves.toBe(
			'67a6479f7b6000f050577eea8b6b5e71d3c704e73a5f5d2aa09f607fce35cf1a'
		);
	});
});

describe('hmacSha256Base64', () => {
	const secret = 'topsecret';
	const data = 'hello world';

	it('matches a known precomputed vector', async () => {
		await expect(hmacSha256Base64(secret, data)).resolves.toBe(
			'Z6ZHn3tgAPBQV37qi2tecdPHBOc6X10qoJ9gf841zxo='
		);
	});

	it('cross-checks against node:crypto for a Uint8Array secret', async () => {
		const keyBytes = new Uint8Array([10, 20, 30, 40, 50]);
		const expected = createHmac('sha256', Buffer.from(keyBytes)).update(data).digest('base64');
		await expect(hmacSha256Base64(keyBytes, data)).resolves.toBe(expected);
	});
});

describe('hmacSha1Base64', () => {
	const secret = 'topsecret';
	const data = 'hello world';

	it('matches a known precomputed vector', async () => {
		await expect(hmacSha1Base64(secret, data)).resolves.toBe('8lutVAYB/zExc24kpI3ZKPqczJM=');
	});
});

// The parameterized form the two DECLARATION-driven verifiers use — the provider
// feedback registry and the plugin inbound contract, which both choose their
// algorithm and encoding at runtime. Each used to import a key and sign inline.
describe('hmacSignature', () => {
	const secret = 'topsecret';
	const data = 'hello world';

	it.each([
		['sha256', 'hex'],
		['sha256', 'base64'],
		['sha1', 'hex'],
		['sha1', 'base64'],
		['sha256', 'base64url'],
	] as const)('cross-checks %s/%s against node:crypto', async (algorithm, encoding) => {
		const expected = createHmac(algorithm, secret).update(data).digest(encoding);
		await expect(hmacSignature(secret, data, algorithm, encoding)).resolves.toBe(expected);
	});

	it('agrees with the fixed-algorithm helpers it backs', async () => {
		await expect(hmacSignature(secret, data, 'sha256', 'hex')).resolves.toBe(
			await hmacSha256Hex(secret, data)
		);
		await expect(hmacSignature(secret, data, 'sha256', 'base64')).resolves.toBe(
			await hmacSha256Base64(secret, data)
		);
		await expect(hmacSignature(secret, data, 'sha1', 'base64')).resolves.toBe(
			await hmacSha1Base64(secret, data)
		);
	});

	it('accepts a byte secret, like the Svix scheme needs', async () => {
		const keyBytes = new Uint8Array([10, 20, 30, 40, 50]);
		const expected = createHmac('sha256', Buffer.from(keyBytes)).update(data).digest('base64');
		await expect(hmacSignature(keyBytes, data, 'sha256', 'base64')).resolves.toBe(expected);
	});
});

// The freshness half of the `${timestamp}.${body}` scheme. Both enforcers of
// that scheme read these, so "what counts as a timestamp" is one answer.
describe('isUnixSecondsTimestamp', () => {
	it('accepts one to fifteen ASCII digits', () => {
		expect(isUnixSecondsTimestamp('0')).toBe(true);
		expect(isUnixSecondsTimestamp('1770000000')).toBe(true);
		expect(isUnixSecondsTimestamp('9'.repeat(15))).toBe(true);
	});

	it('rejects everything a numeric coercion would have accepted', () => {
		// Every one of these reads as a plain number to `Number()`, which is what
		// the provider feedback registry used to gate on.
		for (const value of [
			'1e3',
			'0x10',
			'12.0',
			'-1770000000',
			'+1770000000',
			' 1770000000',
			'1770000000 ',
			'',
			'9'.repeat(16),
		]) {
			expect(isUnixSecondsTimestamp(value), value).toBe(false);
		}
	});

	it('rejects an absent header', () => {
		expect(isUnixSecondsTimestamp(null)).toBe(false);
		expect(isUnixSecondsTimestamp(undefined)).toBe(false);
	});
});

describe('clampToleranceSeconds', () => {
	it('floors at one second, so a typo is not an outage', () => {
		expect(clampToleranceSeconds(0, 900)).toBe(1);
		expect(clampToleranceSeconds(-300, 900)).toBe(1);
	});

	it('ceils at the maximum, so a declaration cannot widen its own replay window', () => {
		expect(clampToleranceSeconds(31_536_000, 900)).toBe(900);
		expect(clampToleranceSeconds(Number.POSITIVE_INFINITY, 900)).toBe(900);
	});

	it('truncates a fractional declaration', () => {
		expect(clampToleranceSeconds(300.9, 900)).toBe(300);
	});
});

describe('isWithinTimestampTolerance', () => {
	const nowMs = 1_770_000_000_000;
	const nowSeconds = nowMs / 1000;

	it('accepts inside the window, in both directions', () => {
		expect(isWithinTimestampTolerance(String(nowSeconds), 300, nowMs)).toBe(true);
		expect(isWithinTimestampTolerance(String(nowSeconds - 299), 300, nowMs)).toBe(true);
		// A far-FUTURE timestamp is how a capture would be parked for later, so the
		// window is bounded on that side too.
		expect(isWithinTimestampTolerance(String(nowSeconds + 299), 300, nowMs)).toBe(true);
	});

	it('rejects outside the window, in both directions', () => {
		expect(isWithinTimestampTolerance(String(nowSeconds - 301), 300, nowMs)).toBe(false);
		expect(isWithinTimestampTolerance(String(nowSeconds + 301), 300, nowMs)).toBe(false);
	});

	it('rejects rather than accepts when the tolerance is not a number', () => {
		expect(isWithinTimestampTolerance(String(nowSeconds), Number.NaN, nowMs)).toBe(false);
	});
});
