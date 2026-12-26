import { describe, expect, it } from 'vitest';
import { MIN_PASSWORD_LENGTH, meetsMinPasswordLength } from '../passwordPolicy';

describe('password policy', () => {
	it('accepts a password exactly at the minimum and rejects one character less', () => {
		expect(meetsMinPasswordLength('a'.repeat(MIN_PASSWORD_LENGTH))).toBe(true);
		expect(meetsMinPasswordLength('a'.repeat(MIN_PASSWORD_LENGTH - 1))).toBe(false);
	});
});
