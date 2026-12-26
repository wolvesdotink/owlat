import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { preheaderTextHtml, withVisiblePreview, withoutMobileOnlyHtml } from '../preheader';
import { renderEmailHtml } from '../renderer';
import type { RenderOptions } from '../types';

const text = (html: string, content: object = {}) =>
	({
		id: html,
		type: 'text',
		content: { html, fontSize: 16, textColor: '#333333', ...content },
	}) as unknown as EditorBlock;
const container = (items: EditorBlock[], content: object = {}) =>
	({ id: 'box', type: 'container', content: { items, maxWidth: 60, ...content } }) as EditorBlock;
const phone = { hideOnDesktop: true };

describe('withoutMobileOnlyHtml', () => {
	it.each<[string, RenderOptions]>([
		['a rendered email', {}],
		['a minified email', { minify: true }],
		['an email whose CSS adds to every div', { customCss: 'div{letter-spacing:1px}' }],
	])('removes the blocks only phones show from %s', (_name, options) => {
		const nested = container([text('Two', phone), text('Kept')]);
		const whole = container([text('One'), text('Three', phone)], { ...phone, marginTop: 8 });
		const html = withoutMobileOnlyHtml(renderEmailHtml([whole, nested, text('Last')], options));
		expect(html).not.toMatch(/One|Two|Three|class="owlat-hide-desktop"/);
		expect(html).toMatch(/Kept[\s\S]*Last/);
		expect(html.match(/<div/g)).toHaveLength(html.match(/<\/div>/g)!.length);
	});

	it('leaves an email without such blocks alone', () => {
		const html = renderEmailHtml([container([text('One')]), text('Two', { hideOnMobile: true })]);
		expect(withoutMobileOnlyHtml(html)).toBe(html);
	});
});

describe('withVisiblePreview', () => {
	const preview = (blocks: EditorBlock[], options?: RenderOptions) =>
		preheaderTextHtml(withVisiblePreview(renderEmailHtml(blocks, options)));

	it('previews the first text everyone sees when a mobile-only block opens the email', () => {
		expect(preview([text('Phone', phone), text('A &amp; B', { hideOnMobile: true })])).toBe(
			'A &amp; B'
		);
		expect(preview([container([text('Phone', phone), text('Box')]), text('End')])).toBe('Box End');
	});

	it('changes nothing for an email with a preheader or with nothing hidden in its opening', () => {
		const long = 'word '.repeat(60);
		for (const [blocks, options] of [
			[[text('Phone', phone), text('Desktop')], { preheaderText: 'Mine' }],
			[[text('Desktop')], {}],
			[[text(long), text('Phone', phone)], {}],
			[[text('Phone', phone)], {}],
		] as [EditorBlock[], RenderOptions][]) {
			const html = renderEmailHtml(blocks, options);
			expect(withVisiblePreview(html)).toBe(html);
		}
	});
});
