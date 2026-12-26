import { describe, it, expect } from 'vitest';
import { computeButtonTextColor } from '../colors';

describe('computeButtonTextColor', () => {
	it('returns white text for dark background', () => {
		expect(computeButtonTextColor('#000000')).toBe('#ffffff');
	});

	it('returns white text for blue', () => {
		expect(computeButtonTextColor('#0000ff')).toBe('#ffffff');
	});

	it('returns dark text for yellow', () => {
		expect(computeButtonTextColor('#ffff00')).toBe('#12110e');
	});

	it('returns dark text for green', () => {
		// Green has high luminance weight (0.587)
		expect(computeButtonTextColor('#00ff00')).toBe('#12110e');
	});

	it('handles hex without # prefix', () => {
		expect(computeButtonTextColor('000000')).toBe('#ffffff');
	});
});
