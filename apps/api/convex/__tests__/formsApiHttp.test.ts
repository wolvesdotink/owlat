import { describe, it, expect } from 'vitest';
import { isValidEmail } from '../lib/inputGuards';

/**
 * Tests for pure helper functions used across public API endpoints.
 * Tests parseFormData by constructing Request objects with different content types.
 */

describe('isValidEmail', () => {
	describe('valid emails', () => {
		it('should accept email with numbers', () => {
			expect(isValidEmail('user123@example456.com')).toBe(true);
		});

		it('should accept email with underscores', () => {
			expect(isValidEmail('user_name@example.com')).toBe(true);
		});
	});

	describe('invalid emails', () => {
		it('should reject string without local part', () => {
			expect(isValidEmail('@example.com')).toBe(false);
		});

		it('should reject email with spaces', () => {
			expect(isValidEmail('user @example.com')).toBe(false);
			expect(isValidEmail('user@ example.com')).toBe(false);
			expect(isValidEmail(' user@example.com')).toBe(false);
		});

		it('should reject double @', () => {
			expect(isValidEmail('user@@example.com')).toBe(false);
		});
	});
});
