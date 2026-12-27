import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderEmailHtml } from '../../../renderer';
import { validateBlocks } from '../../../validator';

const raw = (html: string): EditorBlock =>
	({ id: 'r1', type: 'rawHtml', content: { html } }) as unknown as EditorBlock;

const issues = (html: string) =>
	validateBlocks([raw(html)]).issues.filter((issue) => issue.blockType === 'rawHtml');
const codes = (html: string) => issues(html).map((issue) => issue.code);
const message = (html: string, code: string) =>
	issues(html).find((issue) => issue.code === code)?.message;

describe('rawHtml: what the author is told about removed markup', () => {
	it('says nothing when everything is kept', () => {
		expect(
			issues(
				'<!-- note --><center><table role="presentation" bgcolor="#ffffff" width="100%"><tr><td style="padding:8px; background: url(https://example.com/a.png)"><font color="red">Hi</font><img src="https://example.com/a.png" alt=""></td></tr></table></center>'
			)
		).toEqual([]);
	});

	it('names removed tags, attributes and styles', () => {
		expect(
			message(
				'<form action="/x"><p data-x="1" style="position:fixed;color:red;margin:-5px">a</p></form><a href="javascript:alert(1)">b</a>',
				'RAWHTML_REMOVED'
			)
		).toBe(
			'Removed when the email renders: tags <form>; attributes data-x on <p>, href on <a>; styles position, margin'
		);
	});

	it('reports a style removed from one element and kept on another', () => {
		expect(
			message('<p style="margin:0">a</p><p style="margin:-10px">b</p>', 'RAWHTML_REMOVED')
		).toContain('styles margin');
	});

	it('shortens a long list', () => {
		const html = Array.from({ length: 14 }, (_, i) => `<x-tag${i}>a</x-tag${i}>`).join('');
		expect(message(html, 'RAWHTML_REMOVED')).toMatch(/<x-tag9> and 4 more$/);
	});

	it('reports <style> elements and conditional comments', () => {
		expect(codes('<style>p{color:red}</style><p>a</p>')).toEqual(['RAWHTML_STYLE_TAG']);
		expect(codes('<!--[if mso]><table><tr><td><![endif]--><p>a</p>')).toEqual([
			'RAWHTML_CONDITIONAL_COMMENT',
		]);
		expect(codes('<!--[if !mso]><!--><p>a</p><!--<![endif]-->')).toEqual([
			'RAWHTML_CONDITIONAL_COMMENT',
		]);
	});

	it('reports scripts, handlers and frames once, as removed', () => {
		expect(codes('<script>1</script>')).toEqual(['RAWHTML_SCRIPT_TAG']);
		expect(codes('<p onclick="x()">a</p>')).toEqual(['RAWHTML_INLINE_HANDLERS']);
		expect(codes('<iframe src="https://example.com"></iframe>')).toEqual(['RAWHTML_IFRAME']);
		expect(message('<iframe></iframe>', 'RAWHTML_IFRAME')).toContain('removed');
	});
});

describe('rawHtml: rounded borders on tables', () => {
	const rounded = 'border:1px solid #1e3a8a;border-radius:12px';
	const table = (style: string, cell = '') =>
		`<table style="${style}"><tr><td style="${cell}">a</td></tr></table>`;

	it('says how to keep them, which the head style collapses', () => {
		const html = table(rounded);
		expect(codes(html)).toEqual(['RAWHTML_SQUARE_CORNERS']);
		expect(message(html, 'RAWHTML_SQUARE_CORNERS')).toContain('border-collapse:separate!important');
		expect(codes(table('', rounded))).toEqual(['RAWHTML_SQUARE_CORNERS']);
		expect(codes(table(`${rounded};border-collapse:separate`))).toEqual(['RAWHTML_SQUARE_CORNERS']);
	});

	it.each([
		'border:1px solid red;border-radius:0 0 12px 12px',
		'border: 0.5px solid red; border-radius: 0.5rem',
		'border-style:solid;border-width:0 1px;border-radius:12px',
	])('says so for %s', (style) => {
		expect(codes(table(style))).toEqual(['RAWHTML_SQUARE_CORNERS']);
	});

	it('says nothing where the corners are round or there is no border to round', () => {
		expect(codes(table(`${rounded};border-collapse:separate!important`))).toEqual([]);
		expect(codes(table('border-collapse: separate !important', rounded))).toEqual([]);
		expect(codes(table('border-radius:12px;background-color:#fef3c7'))).toEqual([]);
		expect(codes(table('border: none; border-radius: 12px'))).toEqual([]);
		expect(codes(table('border: 1px solid red; border-radius: 0'))).toEqual([]);
		expect(codes(table('border:0 solid #1e3a8a;border-radius:12px'))).toEqual([]);
		expect(codes(`<div style="${rounded}">a</div>`)).toEqual([]);
	});

	it('reads a long number and tables nobody closes once', () => {
		expect(codes(table(`border:${'1'.repeat(400_000)}`))).toEqual([]);
		expect(codes('<table '.repeat(80_000))).toEqual([]);
	});
});

describe('text: strikethrough', () => {
	it('reaches the sent email', () => {
		const text = {
			id: 't1',
			type: 'text',
			content: {
				html: 'Now <s>20</s> <strike>30</strike> 10',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333333',
			},
		} as unknown as EditorBlock;
		expect(renderEmailHtml([text])).toContain('Now <s>20</s> <strike>30</strike> 10');
	});
});

describe('rawHtml: `!important` in the author’s styles', () => {
	const styleIn = (client: 'gmxWeb' | 'appleMail', style: string) =>
		/<p style="([^"]*)"/.exec(
			renderEmailHtml([raw(`<p style="margin:0;${style}">a</p>`)], { targetClient: client })
		)?.[1];

	it('has a copy without it for GMX and WEB.DE, which drop such declarations', () => {
		expect(styleIn('gmxWeb', 'color:#b91c1c!important')).toBe('margin:0;color:#b91c1c');
		expect(styleIn('gmxWeb', 'background-color:rgba(0,0,0,0.5) !important')).toBe(
			'margin:0;background-color:#808080'
		);
	});

	it('outranks a later declaration there too', () => {
		expect(styleIn('gmxWeb', 'color:#b91c1c!important;color:#1d4ed8')).toBe(
			'margin:0;color:#1d4ed8;color:#b91c1c'
		);
	});

	it('stays for the clients that follow it', () => {
		expect(styleIn('appleMail', 'color:#b91c1c!important')).toBe(
			'margin:0;color:#b91c1c;color:#b91c1c !important'
		);
	});

	it('counts for the text colours dark mode keeps on the element', () => {
		const html = renderEmailHtml([
			raw('<div style="background:#111827!important;background:#ffffff">a</div>'),
		]);
		expect(html).toContain('class="owlat-own-bg owlat-own-dark"');
	});
});
