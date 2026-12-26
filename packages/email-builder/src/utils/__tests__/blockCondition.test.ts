import { describe, it, expect } from 'vitest';
import { normalizeCondition, conditionNeedsValue } from '../blockCondition';

describe('normalizeCondition', () => {
	it('defaults a brand-new condition to "exists"', () => {
		expect(normalizeCondition(undefined, {}).operator).toBe('exists');
	});

	it('preserves the variable while changing the operator', () => {
		const result = normalizeCondition(
			{ variable: 'plan', operator: 'exists' },
			{ operator: 'equals' }
		);
		expect(result).toEqual({ variable: 'plan', operator: 'equals' });
	});

	it('keeps the value for value-operators (equals/notEquals/contains)', () => {
		const eq = normalizeCondition(
			{ variable: 'plan', operator: 'exists' },
			{ operator: 'equals', value: 'pro' }
		);
		expect(eq).toEqual({ variable: 'plan', operator: 'equals', value: 'pro' });

		const contains = normalizeCondition(
			{ variable: 'tags' },
			{ operator: 'contains', value: 'vip' }
		);
		expect(contains.value).toBe('vip');
	});

	it('drops a stale value when switching to a presence-operator (exists/notExists)', () => {
		const result = normalizeCondition(
			{ variable: 'plan', operator: 'equals', value: 'pro' },
			{ operator: 'exists' }
		);
		expect(result).toEqual({ variable: 'plan', operator: 'exists' });
		expect(result).not.toHaveProperty('value');
	});
});

describe('conditionNeedsValue', () => {
	it.each(['equals', 'notEquals', 'contains'] as const)('is true for %s', (op) => {
		expect(conditionNeedsValue(op)).toBe(true);
	});

	it.each(['exists', 'notExists'] as const)('is false for %s', (op) => {
		expect(conditionNeedsValue(op)).toBe(false);
	});

	it('treats undefined as the default presence-operator (no value needed)', () => {
		expect(conditionNeedsValue(undefined)).toBe(false);
	});
});
