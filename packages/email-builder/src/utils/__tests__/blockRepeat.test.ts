import { describe, it, expect } from 'vitest';
import { DEFAULT_ITEM_ALIAS, entryTokens, normalizeRepeat } from '../blockRepeat';

describe('normalizeRepeat', () => {
	it('defaults a brand-new repeat alias to "item"', () => {
		expect(normalizeRepeat(undefined, {}).itemAlias).toBe('item');
	});

	it('preserves the alias while changing the variable', () => {
		const result = normalizeRepeat({ variable: 'rows', itemAlias: 'row' }, { variable: 'lines' });
		expect(result).toEqual({ variable: 'lines', itemAlias: 'row' });
	});

	it('trims the alias and falls back to the default when blank', () => {
		expect(normalizeRepeat(undefined, { itemAlias: '  item ' }).itemAlias).toBe('item');
		expect(normalizeRepeat(undefined, { itemAlias: '   ' }).itemAlias).toBe(DEFAULT_ITEM_ALIAS);
	});

	it('leaves out what would end the token or be escaped in it', () => {
		expect(normalizeRepeat(undefined, { itemAlias: '{{order.line}}' }).itemAlias).toBe('orderline');
		expect(normalizeRepeat(undefined, { itemAlias: `a&b|'"<c>` }).itemAlias).toBe('abc');
		expect(normalizeRepeat(undefined, { itemAlias: 'größe_2' }).itemAlias).toBe('größe_2');
	});

	it('keeps a stored alias as it is, because the Block holds tokens with it', () => {
		const stored = { variable: 'lines', itemAlias: 'order.line' };
		expect(normalizeRepeat(stored, { maxItems: 3 }).itemAlias).toBe('order.line');
	});

	it('keeps a positive integer maxItems and floors fractional input', () => {
		expect(normalizeRepeat(undefined, { variable: 'p', maxItems: 3 }).maxItems).toBe(3);
		expect(normalizeRepeat(undefined, { maxItems: 4.9 }).maxItems).toBe(4);
	});

	it('drops a non-positive or non-finite maxItems (treated as unlimited)', () => {
		expect(normalizeRepeat(undefined, { maxItems: 0 }).maxItems).toBeUndefined();
		expect(normalizeRepeat(undefined, { maxItems: -2 }).maxItems).toBeUndefined();
		expect(normalizeRepeat(undefined, { maxItems: Number.NaN }).maxItems).toBeUndefined();
	});

	it('clears maxItems when explicitly patched to undefined', () => {
		const result = normalizeRepeat(
			{ variable: 'p', itemAlias: 'item', maxItems: 5 },
			{ maxItems: undefined }
		);
		expect(result.maxItems).toBeUndefined();
	});
});

describe('entryTokens', () => {
	const list = (previewValue?: string) => ({ key: 'lines', label: 'Lines', previewValue });

	it("reads every field of the example's entries", () => {
		expect(entryTokens(list('[{"name":"Tent"},{"name":"Stove","qty":2}]'), 'line')).toEqual([
			'{{line.name}}',
			'{{line.qty}}',
		]);
	});

	it('is empty without an example of entries with fields', () => {
		for (const example of [undefined, '', 'Tent', '{"name":"Tent"}', '["Tent", null, [1]]']) {
			expect(entryTokens(list(example), 'line')).toEqual([]);
		}
		expect(entryTokens(undefined, 'line')).toEqual([]);
	});
});
