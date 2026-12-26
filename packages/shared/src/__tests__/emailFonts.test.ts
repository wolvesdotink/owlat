import { describe, expect, it } from 'vitest';
import { brandFontByStack } from '../brandKit';
import { emailFontUrls } from '../emailFonts';

const LORA = "'Lora', Georgia, serif";
const INTER = "'Inter', Arial, sans-serif";
const url = (stack: string) => brandFontByStack(stack)!.webFontUrl!;
const text = (id: string, fontFamily?: string) => ({ id, type: 'text', content: { fontFamily } });

describe('emailFontUrls', () => {
	it('finds web fonts at any depth, once each, after the theme fonts', () => {
		const blocks = [
			text('a', 'Georgia, serif'),
			{
				id: 'b',
				type: 'container',
				content: {
					items: [{ id: 'c', type: 'columns', content: { columns: [[text('d', LORA)], []] } }],
				},
			},
			text('e', LORA),
			text('f', INTER),
		];
		expect(emailFontUrls(blocks, { fontUrls: [url(INTER)] })).toEqual([url(INTER), url(LORA)]);
	});

	it('passes over entries of a stored list that are no Blocks', () => {
		const blocks = [text('a', LORA), null] as unknown as Parameters<typeof emailFontUrls>[0];
		expect(emailFontUrls(blocks, undefined)).toEqual([url(LORA)]);
	});

	it('loads nothing for email-safe, unknown or missing fonts', () => {
		const blocks = [text('a', 'Arial, sans-serif'), text('b', "'Comic Neue', cursive"), text('c')];
		expect(emailFontUrls(blocks, undefined)).toEqual([]);
	});
});
