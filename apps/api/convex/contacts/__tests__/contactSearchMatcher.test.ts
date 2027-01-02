/**
 * `contactSearchMatcher` stands in for the `search_contacts` index where the
 * index stops short. Each case is the index's own answer on a Convex backend.
 */
import { describe, expect, it } from 'vitest';
import { contactSearchMatcher } from '../listing';

const LONG = 'averyveryveryverylonglocalpartthatislong';
const filler = (count: number) => Array.from({ length: count }, (_, i) => `zzq${i}`).join(' ');

describe('contactSearchMatcher', () => {
	it.each([
		['anna.müller@example.com anna müller', 'müll', true],
		['anna.müller@example.com anna müller', 'mull', false],
		["o_brien@example.com conor o'brien", 'brien', true],
		["o_brien@example.com conor o'brien", 'o_b', true],
		['jl@example.com jean-luc picard', 'jean luc pic', true],
		// Any word is enough; only the last one matches as a prefix.
		['jl@example.com jean-luc picard', 'nobody picard', true],
		['jl@example.com jean-luc picard', 'pic nobody', false],
		['jl@example.com jean-luc picard', 'card', false],
		['k@example.com 山田 太郎', '山', true],
		['k@example.com 山田 太郎', '田', false],
		['k@example.com', '@', false],
		[undefined, 'k', false],
		// The index drops a word of 32 bytes or more.
		[`${LONG}@example.com`, 'averyveryvery', false],
		[`${'a'.repeat(31)}@example.com`, 'aaa', true],
		[`${'a'.repeat(32)}@example.com`, 'aaa', false],
		// A search reads 16 words; the sixteenth is the prefix.
		['o@example.com brien', `${filler(15)} bri zzz`, true],
		['o@example.com brien', `${filler(16)} brien`, false],
	])('%s / %s → %s', (searchableText, search, expected) => {
		expect(contactSearchMatcher(search)({ searchableText })).toBe(expected);
	});
});
