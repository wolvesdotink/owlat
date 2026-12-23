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
