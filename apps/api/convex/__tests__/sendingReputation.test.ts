import { describe, it, expect } from 'vitest';
import { calculateRiskLevel } from '../analytics/sendingReputation';

const NOTHING = { totalSent: 0, totalComplaints: 0, bounceRate: 0, complaintRate: 0 };

/** The risk of marketing mail alone, at these rates. */
function risk(bounceRate: number, complaintRate: number, totalSent: number) {
	const totalComplaints = Math.round(complaintRate * totalSent);
	return calculateRiskLevel({
		marketing: { totalSent, totalComplaints, bounceRate, complaintRate },
		transactional: NOTHING,
	});
}

describe('calculateRiskLevel', () => {
	it('returns "low" when below minimum sample size', () => {
		expect(risk(0.15, 0.005, 50)).toBe('low');
		expect(risk(0.5, 0.1, 99)).toBe('low');
	});

	it('returns "low" when both rates are below medium thresholds', () => {
		expect(risk(0.01, 0.0005, 1000)).toBe('low');
		expect(risk(0, 0, 500)).toBe('low');
	});

	it('returns "medium" when bounce rate >= 2%', () => {
		expect(risk(0.02, 0, 1000)).toBe('medium');
		expect(risk(0.03, 0, 1000)).toBe('medium');
	});

	it('returns "medium" when complaint rate >= 0.1%', () => {
		expect(risk(0, 0.001, 1000)).toBe('medium');
		expect(risk(0.01, 0.0015, 1000)).toBe('medium');
	});

	it('returns "high" when bounce rate >= 5%', () => {
		expect(risk(0.05, 0, 1000)).toBe('high');
		expect(risk(0.07, 0, 1000)).toBe('high');
	});

	it('returns "high" when complaint rate >= 0.2%', () => {
		expect(risk(0, 0.002, 1000)).toBe('high');
		expect(risk(0.01, 0.0025, 1000)).toBe('high');
	});

	it('returns "critical" when bounce rate >= 10%', () => {
		expect(risk(0.1, 0, 1000)).toBe('critical');
		expect(risk(0.15, 0, 1000)).toBe('critical');
	});

	it('returns "critical" when complaint rate >= 0.3% (Gmail/Yahoo threshold)', () => {
		expect(risk(0, 0.003, 2000)).toBe('critical');
		expect(risk(0, 0.005, 1000)).toBe('critical');
	});

	it('returns "high" for a complaint rate over 0.3% on fewer than five complaints', () => {
		expect(risk(0, 0.004, 1000)).toBe('high');
	});

	it('returns the worse of the two streams', () => {
		const bad = { totalSent: 1000, totalComplaints: 0, bounceRate: 0.12, complaintRate: 0 };
		const good = { ...bad, totalSent: 100_000, bounceRate: 0 };
		expect(calculateRiskLevel({ marketing: good, transactional: bad })).toBe('critical');
		expect(calculateRiskLevel({ marketing: bad, transactional: good })).toBe('critical');
	});

	it('returns highest severity when multiple thresholds exceeded', () => {
		// Both bounce (high) and complaint (critical)
		expect(risk(0.06, 0.004, 2000)).toBe('critical');
		// Both bounce (medium) and complaint (high)
		expect(risk(0.03, 0.002, 1000)).toBe('high');
	});

	it('handles exact threshold boundary (>=)', () => {
		// Exactly at medium threshold
		expect(risk(0.02, 0, 100)).toBe('medium');
		// Exactly at high threshold
		expect(risk(0.05, 0, 100)).toBe('high');
		// Exactly at critical threshold
		expect(risk(0.1, 0, 100)).toBe('critical');
	});

	it('handles zero sends gracefully', () => {
		expect(risk(0, 0, 0)).toBe('low');
	});
});
