import { describe, expect, it } from 'vitest';
import { contrastRatio, normalizeCssColor, parseCssColor } from '../cssColor';

describe('parseCssColor', () => {
	it('parses 6-digit hex', () => {
		expect(parseCssColor('#1a2b3c')).toEqual({ r: 26, g: 43, b: 60, a: 1 });
	});

	it('parses 3-digit hex', () => {
		expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
	});

	it('parses rgb() and rgba()', () => {
		expect(parseCssColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 1 });
		expect(parseCssColor('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
	});

	it('parses common named colors and transparent', () => {
		expect(parseCssColor('white')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
		expect(parseCssColor('transparent')?.a).toBe(0);
	});

	it('returns null for unparseable values', () => {
		expect(parseCssColor('var(--x)')).toBeNull();
		expect(parseCssColor('linear-gradient(red, blue)')).toBeNull();
	});
});

describe('contrast', () => {
	it('black vs white is 21:1', () => {
		expect(contrastRatio({ r: 0, g: 0, b: 0, a: 1 }, { r: 255, g: 255, b: 255, a: 1 })).toBeCloseTo(
			21,
			1
		);
	});
});

describe('parseCssColor named colors', () => {
	it('knows the full CSS named color list', () => {
		expect(parseCssColor('whitesmoke')).toEqual({ r: 245, g: 245, b: 245, a: 1 });
		expect(parseCssColor('RebeccaPurple')).toEqual({ r: 102, g: 51, b: 153, a: 1 });
		expect(parseCssColor('notacolor')).toBeNull();
		expect(parseCssColor('constructor')).toBeNull();
	});
});

describe('parseCssColor functional notations', () => {
	it('parses percentage and space-separated rgb()', () => {
		expect(parseCssColor('rgb(100%, 0%, 0%)')).toEqual({ r: 255, g: 0, b: 0, a: 1 });
		expect(parseCssColor('rgb(255 255 255 / 50%)')).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
	});

	it('parses hsl() and hsla()', () => {
		expect(parseCssColor('hsl(0, 0%, 100%)')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
		expect(parseCssColor('hsl(120deg 100% 25%)')).toEqual({ r: 0, g: 128, b: 0, a: 1 });
		expect(parseCssColor('hsla(240, 100%, 50%, 0.5)')).toEqual({ r: 0, g: 0, b: 255, a: 0.5 });
	});

	it('rejects malformed functions', () => {
		expect(parseCssColor('rgb(10, 20)')).toBeNull();
		expect(parseCssColor('hsl(10, 20, 30)')).toBeNull();
		expect(parseCssColor('rgb(var(--x))')).toBeNull();
	});
});

describe('normalizeCssColor', () => {
	it.each([
		['#0F766E', '#0f766e'],
		['#abc', '#aabbcc'],
		['#0f766eff', '#0f766e'],
		['Teal', '#008080'],
		['rgb(15 118 110)', '#0f766e'],
		['hsl(0, 100%, 50%)', '#ff0000'],
		['#0000004d', 'rgba(0,0,0,0.302)'],
		['#0008', 'rgba(0,0,0,0.533)'],
		['hsla(0, 100%, 50%, 25%)', 'rgba(255,0,0,0.25)'],
		['rgba(12, 74, 110, 0)', 'transparent'],
		['Transparent', 'transparent'],
	])('writes %s as %s', (value, expected) => {
		expect(normalizeCssColor(value)).toBe(expected);
	});

	it.each(['blurple', '', '#12', '#12345', 'var(--brand)', 'red;color:blue'])(
		'refuses %j',
		(value) => {
			expect(normalizeCssColor(value)).toBeNull();
		}
	);
});
