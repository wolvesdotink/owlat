/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect } from 'vitest';
import { sanitizeRawHtml } from '@owlat/email-renderer';
import { htmlToBlocks as convert } from '../htmlToBlocks';
import type {
	TextBlockContent,
	ImageBlockContent,
	EditorBlock,
	TableBlockContent,
} from '../../types';

const htmlToBlocks = (html: string) => convert(html).blocks;
/** The type of each block, with its HTML when it is text. */
const outline = (html: string) =>
	htmlToBlocks(html).map((block) =>
		block.type === 'text' ? (block.content as TextBlockContent).html : block.type
	);

/** Helper: collect types from resulting blocks */
function blockTypes(blocks: EditorBlock[]) {
	return blocks.map((b) => b.type);
}

describe('htmlToBlocks', () => {
	// ── Plain text ──────────────────────────────────────────────────────────

	it('converts plain text to a single text block', () => {
		const blocks = htmlToBlocks('Hello world');
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.type).toBe('text');
		expect((blocks[0]!.content as TextBlockContent).html).toBe('Hello world');
		expect((blocks[0]!.content as TextBlockContent).blockType).toBe('paragraph');
	});

	it('returns empty array for whitespace-only input', () => {
		expect(htmlToBlocks('   ')).toHaveLength(0);
		expect(htmlToBlocks('')).toHaveLength(0);
	});

	// ── Paragraphs with inline formatting ───────────────────────────────────

	it('preserves bold and italic in a paragraph', () => {
		const blocks = htmlToBlocks('<p>Hello <b>bold</b> and <i>italic</i></p>');
		expect(blocks).toHaveLength(1);
		const html = (blocks[0]!.content as TextBlockContent).html;
		expect(html).toContain('<strong>bold</strong>');
		expect(html).toContain('<em>italic</em>');
	});

	it('preserves links in a paragraph', () => {
		const blocks = htmlToBlocks('<p>Visit <a href="https://example.com">here</a></p>');
		expect(blocks).toHaveLength(1);
		const html = (blocks[0]!.content as TextBlockContent).html;
		expect(html).toContain('<a href="https://example.com">here</a>');
	});

	it('preserves underline and strikethrough', () => {
		const blocks = htmlToBlocks('<p><u>underline</u> and <s>strike</s></p>');
		expect(blocks).toHaveLength(1);
		const html = (blocks[0]!.content as TextBlockContent).html;
		expect(html).toContain('<u>underline</u>');
		expect(html).toContain('<s>strike</s>');
	});

	// ── Headings ────────────────────────────────────────────────────────────

	it('converts h1 to text block with blockType h1', () => {
		const blocks = htmlToBlocks('<h1>Title</h1>');
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.type).toBe('text');
		const content = blocks[0]!.content as TextBlockContent;
		expect(content.blockType).toBe('h1');
		expect(content.fontSize).toBe(32);
		expect(content.html).toBe('Title');
	});

	it('converts h2 to text block with blockType h2', () => {
		const blocks = htmlToBlocks('<h2>Subtitle</h2>');
		const content = blocks[0]!.content as TextBlockContent;
		expect(content.blockType).toBe('h2');
		expect(content.fontSize).toBe(24);
	});

	it('converts h3 to text block with blockType h3', () => {
		const blocks = htmlToBlocks('<h3>Section</h3>');
		const content = blocks[0]!.content as TextBlockContent;
		expect(content.blockType).toBe('h3');
		expect(content.fontSize).toBe(20);
	});

	// ── Images ──────────────────────────────────────────────────────────────

	it('converts img to image block with src and alt', () => {
		const blocks = htmlToBlocks('<img src="https://example.com/img.png" alt="Photo">');
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.type).toBe('image');
		const content = blocks[0]!.content as ImageBlockContent;
		expect(content.src).toBe('https://example.com/img.png');
		expect(content.alt).toBe('Photo');
	});

	it('skips img without src', () => {
		const blocks = htmlToBlocks('<img alt="no source">');
		expect(blocks).toHaveLength(0);
	});

	// ── Divider ─────────────────────────────────────────────────────────────

	it('converts hr to divider block', () => {
		const blocks = htmlToBlocks('<hr>');
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.type).toBe('divider');
	});

	// ── Lists ───────────────────────────────────────────────────────────────

	it('keeps a list in one text block, nesting, links and marks included', () => {
		expect(
			outline(
				'<ul><li><a href="https://example.com">A</a></li><li><b>B</b><ul><li>C</li></ul></li></ul>'
			)
		).toEqual([
			'<ul><li><a href="https://example.com">A</a></li><li><strong>B</strong><ul><li>C</li></ul></li></ul>',
		]);
	});

	it('keeps ordered-list numbering aligned across an empty item', () => {
		expect(outline('<ol><li>First</li><li></li><li>Third</li></ol>')).toEqual([
			'<ol><li>First</li><li></li><li>Third</li></ol>',
		]);
	});

	it('keeps a link and bold text that stand outside a paragraph', () => {
		expect(outline('<a href="https://example.com">Go</a> <b>now</b>')).toEqual([
			'<a href="https://example.com">Go</a> <strong>now</strong>',
		]);
	});

	it('turns a blank line into a spacer', () => {
		expect(outline('<p>a</p><br><p>b</p>')).toEqual(['a', 'spacer', 'b']);
	});

	// ── Mixed content ───────────────────────────────────────────────────────

	it('handles mixed heading + paragraph + image', () => {
		const html = `
			<h1>Welcome</h1>
			<p>Some text here</p>
			<img src="https://example.com/photo.jpg" alt="A photo">
		`;
		const blocks = htmlToBlocks(html);
		expect(blockTypes(blocks)).toEqual(['text', 'text', 'image']);
		expect((blocks[0]!.content as TextBlockContent).blockType).toBe('h1');
		expect((blocks[1]!.content as TextBlockContent).blockType).toBe('paragraph');
	});

	it('handles heading + list + divider', () => {
		const html = `
			<h2>Features</h2>
			<ul><li>Fast</li><li>Simple</li></ul>
			<hr>
			<p>Footer text</p>
		`;
		const blocks = htmlToBlocks(html);
		expect(blockTypes(blocks)).toEqual(['text', 'text', 'divider', 'text']);
	});

	// ── Google Docs ─────────────────────────────────────────────────────────

	it('strips Google Docs internal wrapper', () => {
		const html = `
			<b id="docs-internal-guid-abc123">
				<p>Google Docs paragraph</p>
			</b>
		`;
		const blocks = htmlToBlocks(html);
		expect(blocks).toHaveLength(1);
		expect((blocks[0]!.content as TextBlockContent).html).toContain('Google Docs paragraph');
	});

	// ── Notion ──────────────────────────────────────────────────────────────

	it('strips Notion data-block-id wrappers', () => {
		const html = `
			<div data-block-id="abc-123">
				<p>Notion paragraph</p>
			</div>
		`;
		const blocks = htmlToBlocks(html);
		expect(blocks).toHaveLength(1);
		expect((blocks[0]!.content as TextBlockContent).html).toContain('Notion paragraph');
	});

	// ── Nested divs ─────────────────────────────────────────────────────────

	it('unwraps nested divs to extract content', () => {
		const html = `
			<div><div><div><p>Deeply nested</p></div></div></div>
		`;
		const blocks = htmlToBlocks(html);
		expect(blocks).toHaveLength(1);
		expect((blocks[0]!.content as TextBlockContent).html).toContain('Deeply nested');
	});

	// ── Block IDs ───────────────────────────────────────────────────────────

	it('generates unique block IDs with block- prefix', () => {
		const blocks = htmlToBlocks('<p>A</p><p>B</p>');
		expect(blocks).toHaveLength(2);
		expect(blocks[0]!.id).toMatch(/^block-/);
		expect(blocks[1]!.id).toMatch(/^block-/);
		expect(blocks[0]!.id).not.toBe(blocks[1]!.id);
	});

	// ── Tables ──────────────────────────────────────────────────────────────

	it('turns a table of values into a table block', () => {
		const [block, ...rest] = htmlToBlocks(
			'<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea &amp; milk</td><td>3.50</td></tr></table>'
		);
		expect(rest).toEqual([]);
		const { headers, rows } = block!.content as TableBlockContent;
		expect(headers).toEqual(['Item', 'Price']);
		expect(rows).toEqual([['Tea & milk', '3.50']]);
	});

	it('unwraps a layout table into its text', () => {
		expect(outline('<table><tr><td>Cell 1</td><td>Cell 2</td></tr></table>')).toEqual([
			'Cell 1',
			'Cell 2',
		]);
	});

	// ── Sanitization ────────────────────────────────────────────────────────

	it('strips disallowed tags but keeps content', () => {
		const blocks = htmlToBlocks('<p>Hello <script>alert("xss")</script> world</p>');
		expect(blocks).toHaveLength(1);
		const html = (blocks[0]!.content as TextBlockContent).html;
		expect(html).not.toContain('<script>');
		expect(html).toContain('world');
	});
	it.each([
		['b', 'strong'],
		['strong', 'strong'],
		['i', 'em'],
		['em', 'em'],
		['u', 'u'],
		['s', 's'],
		['strike', 's'],
		['sub', 'sub'],
		['sup', 'sup'],
		['code', 'code'],
	])('sends pasted <%s> formatting as the editor shows it', (tag, written) => {
		const [block] = htmlToBlocks(`<p>a <${tag}>b</${tag}></p>`);
		const { html } = block!.content as TextBlockContent;
		expect(html).toBe(`a <${written}>b</${written}>`);
		expect(sanitizeRawHtml(html)).toBe(html);
	});

	it('drops javascript: links from imported text', () => {
		const blocks = htmlToBlocks('<p>Go <a href="javascript:alert(1)">x</a></p>');
		const html = (blocks[0]!.content as TextBlockContent).html;
		expect(html).toContain('x');
		expect(html).not.toContain('javascript:');
	});

	it('drops event handlers and unsafe styles from imported text', () => {
		const blocks = htmlToBlocks(
			'<h1>T<img src="x" onerror="alert(1)"></h1><p><span style="position: fixed; color: red">s</span></p>'
		);
		const heading = (blocks[0]!.content as TextBlockContent).html;
		const para = (blocks[1]!.content as TextBlockContent).html;
		expect(heading).not.toContain('onerror');
		expect(para).not.toContain('position');
		expect(para).toBe('s');
	});

	it('counts the pictures it leaves out', () => {
		const { blocks, droppedImages } = convert(
			'<p>a</p><img src="data:image/png;base64,AA"><img src="file:///tmp/a.png">'
		);
		expect(blocks).toHaveLength(1);
		expect(droppedImages).toBe(2);
	});

	it('takes text copied in a text editor as it was, colours included', () => {
		const html = '<p>a <span style="color:#ff0000">red</span></p><p>b</p>';
		expect(outline(`<div data-owlat-text="">${html}</div>`)).toEqual([html]);
	});
});
