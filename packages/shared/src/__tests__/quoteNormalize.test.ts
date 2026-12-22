/**
 * The quote normalization grounding and the reader share: composed and
 * decomposed spellings normalize alike over whole combining sequences, and
 * the offset map leads every normalized unit back to its raw range.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeForQuote, normalizeWithMap } from '../quoteNormalize';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('quoteNormalize', () => {
	it('spends no Unicode normalization on plain text, only on what needs it', () => {
		const normalize = vi.spyOn(String.prototype, 'normalize');
		const ascii = 'The refund `is` due.\r\n\t'.repeat(1_000);
		expect(normalizeWithMap(ascii).normalized.startsWith("The refund 'is' due. The")).toBe(true);
		expect(normalize).not.toHaveBeenCalled();

		normalizeWithMap(`${ascii}Café${ascii}`);
		expect(normalize.mock.calls.length).toBeLessThan(10);
	});

	it('joins blanks and marks across the edge between plain and other text', () => {
		const text = 'a \u00a0 b\u0301c \u200b d ';
		const { normalized, from, to } = normalizeWithMap(text);
		expect(normalized).toBe('a b\u0301c d');
		expect(from).toHaveLength(normalized.length);
		expect(text.slice(from[1], to[1])).toBe(' \u00a0 ');
		// The mark belongs to its letter, although the letter alone is ASCII.
		expect(text.slice(from[2], to[3])).toBe('b\u0301');
	});

	it('normalizes composed and decomposed spellings alike', () => {
		const text = 'Café and Café and Cafȩ́';
		const { normalized } = normalizeWithMap(text);
		expect(normalized.split('Café').length - 1).toBe(2);
		expect(normalizeForQuote('Café')).toBe('Café');
	});

	it('maps a normalized match back to the raw range, marks included', () => {
		const text = 'see Café now';
		const hay = normalizeWithMap(text);
		const at = hay.normalized.indexOf('Café');
		expect(text.slice(hay.from[at], hay.to[at + 3])).toBe('Café');
	});

	it('folds quotes, dashes, invisible characters and whitespace', () => {
		expect(normalizeForQuote('  “ﬁnal” offer —\n\tnow​ ')).toBe('"final" offer - now');
	});
});
