import { describe, expect, it } from 'vitest';
import { cssFunctionUnits, srcsetCandidates } from '../postboxResourceParsers';

describe('srcsetCandidates', () => {
	const urls = (srcset: string) => srcsetCandidates(srcset).map(({ url }) => url);

	it('reports where each candidate sits', () => {
		const srcset = ' cid:a 1x, //cdn.example/b,, data:c,d 2x ';
		const candidates = srcsetCandidates(srcset);
		expect(candidates.map(({ url }) => url)).toEqual(['cid:a', '//cdn.example/b', 'data:c,d']);
		expect(candidates.map(({ start, end }) => srcset.slice(start, end))).toEqual([
			'cid:a 1x',
			'//cdn.example/b',
			'data:c,d 2x ',
		]);
	});

	it('ends a URL at ASCII whitespace only', () => {
		expect(urls('data:a\u00a0( , //cdn.example/b 1x')).toEqual([
			'data:a\u00a0(',
			'//cdn.example/b',
		]);
	});

	it('closes descriptor parentheses at the first `)`', () => {
		expect(urls('cid:a ((), //cdn.example/b 2x')).toEqual(['cid:a', '//cdn.example/b']);
		expect(urls('cid:a (x, //cdn.example/b) 2x')).toEqual(['cid:a']);
	});
});

describe('cssFunctionUnits', () => {
	it('reports a string outside every function only when asked', () => {
		const css = `--a:"//cdn.example/a";b:url(cid:c)`;
		expect(cssFunctionUnits(css).map(({ urls }) => urls)).toEqual([['cid:c']]);
		expect(cssFunctionUnits(css, undefined, true)).toEqual([
			{ start: 4, end: 21, urls: ['//cdn.example/a'] },
			{ start: 24, end: 34, urls: ['cid:c'] },
		]);
	});
});
