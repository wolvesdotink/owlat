import { describe, it, expect } from 'vitest';
import { generateSetupToken, isValidSetupToken } from '../setupToken';

describe('generateSetupToken', () => {
	it('mints a prefixed, high-entropy token', () => {
		const token = generateSetupToken();
		expect(token).toMatch(/^stk_[A-Za-z0-9]{40}$/);
	});

	it('gives each call a distinct token', () => {
		expect(generateSetupToken()).not.toBe(generateSetupToken());
	});
});

describe('isValidSetupToken', () => {
	const expected = generateSetupToken();

	it('rejects a missing provided token (fails closed)', () => {
		expect(isValidSetupToken(undefined, expected)).toBe(false);
		expect(isValidSetupToken(null, expected)).toBe(false);
		expect(isValidSetupToken('', expected)).toBe(false);
	});

	it('rejects when no token is configured (fails closed)', () => {
		expect(isValidSetupToken(expected, undefined)).toBe(false);
		expect(isValidSetupToken(expected, null)).toBe(false);
		expect(isValidSetupToken(expected, '')).toBe(false);
	});
});
