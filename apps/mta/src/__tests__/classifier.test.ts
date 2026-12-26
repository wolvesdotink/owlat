import { describe, it, expect } from 'vitest';
import { classifyBounce } from '../bounce/classifier.js';

describe('Bounce classifier', () => {
	describe('hard bounces', () => {
		it('should classify "recipient rejected" as hard bounce', () => {
			const result = classifyBounce('550 Recipient rejected');
			expect(result.bounceType).toBe('hard');
		});
	});

	describe('complaints', () => {
		it('should classify spam complaint as complaint', () => {
			const result = classifyBounce('Feedback-Type: abuse');
			expect(result.type).toBe('complained');
		});
	});
});
