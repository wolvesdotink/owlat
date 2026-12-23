import { describe, expect, it } from 'vitest';
import { latestSupport } from '../caniemailSupport';

describe('latestSupport', () => {
	it.each([
		['a version after a year', { '2011': 'n', '2016': 'n', '16.80': 'y #3' }, 'y'],
		['a whole number JavaScript moved to the front', { '17.4': 'n', '18': 'y' }, 'y'],
		['a whole number older than the last version', { '10.3': 'y', '16': 'a', '16.1': 'n' }, 'n'],
		['dates', { '2019-07': 'y', '2022-12': 'a #1' }, 'a'],
		['an unknown result', { '2019-07': 'y', '2022-12': 'u' }, 'u'],
	])('%s', (_name, versions, expected) => {
		expect(latestSupport(versions as Record<string, string>)).toBe(expected);
	});

	it('has no answer without versions', () => {
		expect(latestSupport({})).toBeNull();
	});
});
