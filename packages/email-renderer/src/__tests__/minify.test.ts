import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { minifyHtml } from '../minify';
import { renderEmailHtml } from '../renderer';
import { blockFixtures } from '../preview/fixtures';

const text = (html: string): EditorBlock => ({
	id: 'text',
	type: 'text',
	content: { html, blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
});
const minified = (html: string): string => {
	const out = renderEmailHtml([text(html)], { minify: true, inlineCss: false });
	return out.slice(out.indexOf('<body'));
};

describe('minified whitespace', () => {
	it.each([
		['<b>a</b> <i>b</i>', '<b>a</b> <i>b</i>'],
		['<b>a</b>\n\t <i>b</i>', '<b>a</b> <i>b</i>'],
		['<b>a </b><i>b</i>', '<b>a </b><i>b</i>'],
		['<b>a</b> <!-- note --> <i>b</i>', '<b>a</b> <i>b</i>'],
		['<a href="https://a.example">a</a> <img src="https://a.example/i.png" />', '</a> <img'],
	])('keeps the space between inline elements of %s', (html, expected) => {
		expect(minified(html)).toContain(expected);
	});

	it('drops whitespace around table parts', () => {
		const html = minified(
			'<table>\n\t<tbody>\n\t\t<tr>\n\t\t\t<td> <b>a</b> <i>b</i> </td>\n\t\t</tr>\n\t</tbody>\n</table>'
		);
		expect(html).toContain('<table><tbody><tr><td><b>a</b> <i>b</i></td></tr></tbody></table>');
	});

	it('leaves preformatted text alone', () => {
		const pre = '<pre>one\n  <b>two</b>\n  <i>three</i></pre>';
		expect(minified(`<p>x</p>${pre}<b>a</b>  <i>b</i>`)).toContain(`${pre}<b>a</b> <i>b</i>`);
		const styled = '<p style="white-space:pre-wrap">one  two\n<b>x</b>  <i>y</i></p>';
		expect(minifyHtml(styled)).toBe(styled);
	});

	it('keeps a character reference in a style attribute whole', () => {
		expect(minifyHtml('<p style="font-family: &quot;Open Sans&quot; ; color: red; ">x</p>')).toBe(
			'<p style="font-family:&quot;Open Sans&quot;;color:red">x</p>'
		);
		expect(minifyHtml('<p style="font-family:&quot;A&quot;">x</p>')).toContain('&quot;A&quot;"');
	});

	it('keeps no-break spaces', () => {
		expect(minified('1\u00a0\u00a0000')).toContain('1\u00a0\u00a0000');
		expect(minifyHtml('<b>a</b>\u00a0<i>\u00a0b</i>')).toBe('<b>a</b>\u00a0<i>\u00a0b</i>');
	});
});

describe('minified conditional comments', () => {
	it('keeps what a `[if !mso]` region shows to every other client', () => {
		const html = renderEmailHtml(blockFixtures.container, { minify: true });
		const full = renderEmailHtml(blockFixtures.container);
		const regions = (value: string) => value.match(/<!--\[if !mso\]><!-->/g)?.length ?? 0;
		expect(regions(full)).toBeGreaterThan(0);
		expect(regions(html)).toBe(regions(full));
		expect(html.match(/<div/g)?.length).toBe(full.match(/<div/g)?.length);
		expect(html.match(/<!\[endif\]-->/g)?.length).toBe(full.match(/<!\[endif\]-->/g)?.length);
	});

	it.each(Object.entries(blockFixtures))('keeps the text and the tags of %s', (_type, blocks) => {
		const visible = (html: string) => html.replace(/[ \t\r\n\f]+/g, '');
		const tags = (html: string) => html.match(/<\/?[a-z][a-z0-9:]*/gi);
		const full = renderEmailHtml(blocks).replace(/;"/g, '"');
		const html = renderEmailHtml(blocks, { minify: true });
		expect(tags(html)).toEqual(tags(full));
		expect(visible(html.replace(/<[^>]*>/g, ''))).toBe(visible(full.replace(/<[^>]*>/g, '')));
	});
});
