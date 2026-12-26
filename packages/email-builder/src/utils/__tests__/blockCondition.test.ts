import { describe, it, expect } from 'vitest';
import {
	normalizeCondition,
	conditionNeedsValue,
	conditionVariables,
	describeCondition,
} from '../blockCondition';
import { translate } from '../../i18n/useBuilderI18n';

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

describe('the values a condition can ask about', () => {
	const variables = [
		{ key: 'email', label: 'Email' },
		{ key: 'firstName', label: 'First name' },
		{ key: 'unsubscribe_link', label: 'Unsubscribe link' },
		{ key: 'company', label: 'Company' },
		{ key: 'items', label: 'items', type: 'array' },
	];
	const keys = (type: 'data' | 'personalization') =>
		conditionVariables(variables, type).map(({ key }) => key);

	it('are the contact fields a campaign or automation carries', () => {
		expect(keys('personalization')).toEqual(['email', 'firstName']);
	});

	it('are every value of a transactional email except lists', () => {
		expect(keys('data')).toEqual(['email', 'firstName', 'unsubscribe_link', 'company']);
	});
});

describe('describeCondition', () => {
	const describeIn = (locale: 'en' | 'de', condition: Parameters<typeof describeCondition>[0]) =>
		describeCondition(condition, [{ key: 'plan', label: 'Plan' }], (key, params) =>
			translate(locale, key, params)
		);

	it('names the variable by its label, or by its key', () => {
		expect(describeIn('en', { variable: 'plan', operator: 'equals', value: 'pro' })).toBe(
			'Only if Plan is exactly "pro"'
		);
		expect(describeIn('en', { variable: 'other', operator: 'exists' })).toBe(
			'Only if other is filled in'
		);
		expect(describeIn('de', { variable: 'plan', operator: 'notExists' })).toBe(
			'Nur wenn Plan leer ist'
		);
	});
});
