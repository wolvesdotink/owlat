import { describe, expect, it } from 'vitest';
import { DEFAULT_BLOCK_PADDING, DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import { DEFAULT_THEME } from '../renderer';
import { getSectionPadding } from '../helpers/padding';

describe('renderer defaults come from @owlat/shared/emailDefaults', () => {
	it('fills in exactly the six theme keys it always has, with the shared values', () => {
		// More keys would reach every block's render context and change the HTML.
		expect(Object.keys(DEFAULT_THEME)).toEqual([
			'primaryColor',
			'fontFamily',
			'backgroundColor',
			'darkModeBackgroundColor',
			'darkModeTextColor',
			'darkModeLinkColor',
		]);
		for (const [key, value] of Object.entries(DEFAULT_THEME)) {
			expect(value, key).toBe(DEFAULT_EMAIL_THEME[key as keyof typeof DEFAULT_THEME]);
		}
	});

	it('pads a block with no padding by the shared block defaults', () => {
		const p = DEFAULT_BLOCK_PADDING;
		expect(getSectionPadding({} as never)).toBe(
			`${p.paddingTop}px ${p.paddingRight}px ${p.paddingBottom}px ${p.paddingLeft}px`
		);
	});
});
