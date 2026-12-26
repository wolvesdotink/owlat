import { describe, expect, it } from 'vitest';
import type { BlockType, EditorBlock } from '@owlat/shared';
import { blockFixtures } from '../preview/fixtures';
import { renderBlockFragment, renderEmailHtml } from '../renderer';
import type { RenderOptions } from '../types';
import { structureProblems } from './helpers/htmlStructure';

const text = (html: string, blockType = 'paragraph', content: object = {}) =>
	({
		id: 'text',
		type: 'text',
		content: { html, blockType, fontSize: 20, textColor: '#333333', ...content },
	}) as EditorBlock;

/** Text as authors type and paste it, and as the API accepts it. */
const RICH_TEXT: Record<string, string> = {
	'plain text': 'Hello <strong>you</strong><br>there',
	'a paragraph': '<p>One</p>',
	paragraphs: '<p>One</p><p style="margin:0">Two</p>',
	'lines from pressing Enter': 'One<div>Two</div><div><br></div>',
	'a heading': '<h2>Title</h2>',
	'a heading and a paragraph': '<h2>Title</h2><p>Text</p>',
	'lists in lists':
		'<ul><li>One<ul><li>Two<ol><li>Three</li></ol></li></ul></li><li><p>Four</p></li></ul>',
	'a list directly in a list': '<ul><li>One</li><ul><li>Two</li></ul></ul>',
	'a link around blocks': '<a href="https://example.com"><h2>Title</h2><p>Text</p></a>',
	'a link around a table': '<a href="https://example.com"><table><tr><td>One</td></tr></table></a>',
	'a link in a link': '<a href="https://example.com">One <a href="https://example.org">two</a></a>',
	'a paragraph in a paragraph': '<p>One<p>Two</p></p>',
	'a block in a paragraph': '<p>One<div>Two</div>three</p>',
	'a table in a paragraph': '<p>One<table><tr><td>Two</td></tr></table></p>',
	'a heading in a heading': '<h1>One<h2>Two</h2></h1>',
	'a tag that is not closed': '<p>One<strong>two',
	'closing tags without a start': 'One</p></div></td></tr></table>two',
	'tags closed in the wrong order': '<b>One<i>two</b>three</i>',
	'text from Word':
		'<p class="MsoNormal"><o:p>&nbsp;</o:p><span>One</span></p><![if !supportLists]><span>·</span><![endif]><!--[if mso]><p>Two</p><![endif]-->',
	'text from Google Docs':
		'<b style="font-weight:normal" id="docs-internal-guid-1"><p dir="ltr"><span>One</span></p><ul><li dir="ltr"><p dir="ltr"><span>Two</span></p></li></ul></b><br>',
	'cells without their table': '<tr><td>One</td><td><p>Two</p></td></tr>',
	'a quote and a line': '<blockquote><p>One</p></blockquote><hr>',
};

const OPTIONS: Record<string, RenderOptions> = {
	defaults: {},
	'right to left': { direction: 'rtl' },
	minified: { minify: true },
};

describe('the HTML of an email needs no repair by a parser', () => {
	describe.each(Object.entries(OPTIONS))('%s', (_name, options) => {
		it.each(Object.keys(blockFixtures) as BlockType[])('%s', (type) => {
			expect(structureProblems(renderEmailHtml(blockFixtures[type], options))).toEqual([]);
		});
	});

	describe.each(Object.entries(RICH_TEXT))('%s', (_name, html) => {
		it.each(['paragraph', 'h1', 'h2'])('in a text block of type %s', (blockType) => {
			const nested = text(html, blockType);
			const blocks = [
				nested,
				{ id: 'box', type: 'container', content: { items: [nested] } },
				{ id: 'row', type: 'columns', content: { columnCount: 2, columns: [[nested], []] } },
				{
					id: 'faq',
					type: 'accordion',
					content: { sections: [{ id: 's', title: 'Title', items: [nested] }] },
				},
			] as EditorBlock[];
			expect(structureProblems(renderEmailHtml(blocks))).toEqual([]);
		});

		it('in a raw HTML block', () => {
			const blocks = [{ id: 'raw', type: 'rawHtml', content: { html } }] as EditorBlock[];
			expect(structureProblems(renderEmailHtml(blocks))).toEqual([]);
		});
	});
});

describe('the element of a heading block', () => {
	const render = (html: string, content: object = {}) =>
		renderBlockFragment(text(html, 'h2', content));

	it.each(['Title', '<h2>Title</h2>', '<h1 style="color:#b91c1c">Title</h1>', '<p>Title</p>'])(
		'is one heading with the block styles for %s',
		(html) => {
			const headings = render(html).match(/<h[1-6][^>]*>/g);
			expect(headings).toHaveLength(1);
			expect(headings![0]).toMatch(/^<h2 style="font-size:20px;color:#333333;/);
		}
	);

	it('lets the text override the block, as a tag inside it did', () => {
		const html = render('<p style="color:#b91c1c;margin:0 0 8px">Title</p>');
		expect(html).toMatch(/<h2 style="[^"]*margin:0;padding:0;color:#b91c1c;margin:0 0 8px">Title</);
	});

	it('is announced as a heading around several paragraphs', () => {
		const html = render('<p>One</p><p>Two</p>', { fontWeight: 400 });
		expect(html).toMatch(/<div role="heading" aria-level="2" style="[^"]*font-weight:400/);
		expect(html).not.toContain('font-weight:bold');
	});

	it('is no second heading around a heading', () => {
		const html = render('<h3>Title</h3><p>Text</p>');
		expect(html).toMatch(/<div style="font-size:20px;[^"]*font-weight:bold"><h3/);
		expect(html).not.toContain('role="heading"');
	});
});

it('table cells without a table leave their text', () => {
	const html = renderBlockFragment(text('<tr><td>One</td><td>Two</td></tr>'));
	expect(
		html
			.replace(/<[^>]*>/g, '')
			.trim()
			.split(/\s+/)
	).toEqual(['One', 'Two']);
});
