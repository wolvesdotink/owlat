import { describe, it, expect } from 'vitest';
import { parseStsPolicy, isMxAllowed } from '../smtp/mtaSts.js';

describe('MTA-STS policy parser', () => {
	it('should parse a valid enforce policy', () => {
		const text = `version: STSv1
mode: enforce
mx: *.google.com
mx: mail.google.com
max_age: 86400`;

		const policy = parseStsPolicy(text, 'test-id');
		expect(policy.mode).toBe('enforce');
		expect(policy.mx).toEqual(['*.google.com', 'mail.google.com']);
		expect(policy.maxAge).toBe(86400);
		expect(policy.version).toBe('test-id');
	});

	it('should handle multiple MX entries', () => {
		const text = `version: STSv1
mode: enforce
mx: aspmx.l.google.com
mx: alt1.aspmx.l.google.com
mx: alt2.aspmx.l.google.com
mx: *.googlemail.com
max_age: 86400`;

		const policy = parseStsPolicy(text, 'v1');
		expect(policy.mx).toHaveLength(4);
	});

	it('should ignore blank lines and extra whitespace', () => {
		const text = `version: STSv1

mode: enforce

mx: *.example.com
max_age: 3600`;

		const policy = parseStsPolicy(text, 'v1');
		expect(policy.mode).toBe('enforce');
		expect(policy.mx).toEqual(['*.example.com']);
	});
});

describe('MX hostname validation', () => {
	it('should not let a wildcard span more than one label (RFC 8461 §4.1)', () => {
		// *.google.com stands for exactly one label: mail.google.com, not
		// sub.mail.google.com.
		expect(isMxAllowed('sub.mail.google.com', ['*.google.com'])).toBe(false);
		expect(isMxAllowed('aspmx.l.google.com', ['*.google.com'])).toBe(false);
		expect(isMxAllowed('aspmx.l.google.com', ['*.l.google.com'])).toBe(true);
	});

	it('should be case-insensitive', () => {
		expect(isMxAllowed('MAIL.GOOGLE.COM', ['*.google.com'])).toBe(true);
		expect(isMxAllowed('mail.google.com', ['*.GOOGLE.COM'])).toBe(true);
	});

	it('should handle trailing dots', () => {
		expect(isMxAllowed('mail.google.com.', ['*.google.com'])).toBe(true);
		expect(isMxAllowed('mail.google.com', ['*.google.com.'])).toBe(true);
	});

	it('should match from multiple patterns', () => {
		const patterns = ['*.google.com', '*.googlemail.com', 'aspmx.l.google.com'];
		expect(isMxAllowed('alt1.google.com', patterns)).toBe(true);
		expect(isMxAllowed('mail.googlemail.com', patterns)).toBe(true);
		expect(isMxAllowed('aspmx.l.google.com', patterns)).toBe(true);
	});
});
