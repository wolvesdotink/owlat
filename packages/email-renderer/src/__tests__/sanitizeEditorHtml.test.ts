import { describe, it, expect } from 'vitest';
import {
	RAW_HTML_POLICY,
	TEXT_HTML_POLICY,
	sanitizeEditorHtml,
	sanitizeRawHtml,
} from '../sanitize';

// Markup the builder's editors produce for ordinary formatting, written the
// way sanitize-html serializes it, so a round trip must return it unchanged.
const LEGITIMATE = [
	'<p><strong>Bold</strong> <em>italic</em> <b>b</b> <i>i</i> <u>under</u> <s>struck</s> <strike>old</strike></p>',
	'<p><a href="https://example.com/path?q=1&amp;r=2" target="_blank" rel="noopener noreferrer">link</a> ',
	'<a href="mailto:hello@example.com">mail</a> <a href="{{unsubscribeUrl}}">unsubscribe</a></p>',
	'<ul><li>one</li><li><strong>two</strong></li></ul><ol><li>first</li></ol><ol start="3"><li>third</li></ol>',
	'<p style="text-align:center"><span style="color:#ff0000">red</span> ',
	'<span style="background-color:rgb(255, 255, 0)">marked</span> ',
	'<span style="font-size:18px;font-weight:bold">big</span></p>',
	'<h2>Heading</h2><p>line<br />break</p>',
	'<p>Hi <span class="variable-tag" contenteditable="false" data-variable="firstName">{{firstName}}</span></p>',
].join('');

describe('sanitizeEditorHtml — legitimate formatting round-trips', () => {
	it('returns representative editor HTML unchanged', () => {
		expect(sanitizeEditorHtml(LEGITIMATE)).toBe(LEGITIMATE);
	});

	it('is idempotent', () => {
		const once = sanitizeEditorHtml('<p>a<br>b &nbsp;<a href="https://x.test">x</a></p>');
		expect(sanitizeEditorHtml(once)).toBe(once);
	});

	it('returns an empty string for empty input', () => {
		expect(sanitizeEditorHtml('')).toBe('');
	});
});

describe('sanitizeEditorHtml — unsafe content', () => {
	it.each([
		['<img src="x" onerror="window.__x=1">', 'onerror'],
		['<a href="javascript:alert(1)">x</a>', 'javascript:'],
		['<a href="  JaVaScRiPt:alert(1)">x</a>', 'alert'],
		['<a href="data:text/html,hi">x</a>', 'data:'],
		['<a href="vbscript:msgbox(1)">x</a>', 'vbscript:'],
		['<script>alert(1)</script>', 'alert'],
		['<svg><script>alert(1)</script></svg>', 'script'],
		['<iframe src="https://x.test"></iframe>', 'iframe'],
		['<span style="position:fixed;color:red">x</span>', 'position'],
		['<span data-other="1">x</span>', 'data-other'],
		['<span contenteditable="true">x</span>', 'contenteditable'],
		['<p contenteditable="false">x</p>', 'contenteditable'],
		['<ol start="0"><li>x</li></ol>', 'start'],
		['<ol start="-2"><li>x</li></ol>', 'start'],
		['<ol start="3 onclick=alert(1)"><li>x</li></ol>', 'start'],
		['<ol start="99999999999"><li>x</li></ol>', 'start'],
		['<ul start="3"><li>x</li></ul>', 'start'],
	])('removes %s', (input, marker) => {
		expect(sanitizeEditorHtml(input)).not.toContain(marker);
	});

	it('never lets more through than the raw-HTML policy, apart from the editor additions', () => {
		const input =
			'<a href="https://x.test" onclick="x()">a</a><form><input></form><style>p{}</style>';
		expect(sanitizeEditorHtml(input)).toBe(sanitizeRawHtml(input));
	});
});

describe('the policy summaries the docs are generated from', () => {
	it('lists the tags the text policy keeps, and only those', () => {
		for (const tag of TEXT_HTML_POLICY.tags) {
			const html =
				tag === 'br' || tag === 'hr' || tag === 'img' || tag === 'source'
					? `<${tag}>`
					: `<${tag}>x</${tag}>`;
			expect(sanitizeEditorHtml(html), tag).toContain(`<${tag}`);
		}
		expect(TEXT_HTML_POLICY.tags).not.toContain('script');
		expect(sanitizeEditorHtml('<marquee>x</marquee>')).toBe('x');
	});

	it('lists a style property with the pattern its value must match', () => {
		expect(TEXT_HTML_POLICY.styles['font-weight']).toEqual([
			'/^(normal|bold|bolder|lighter|[1-9]00)$/i',
		]);
		expect(sanitizeEditorHtml('<p style="font-weight: bold; position: fixed">x</p>')).toBe(
			'<p style="font-weight:bold">x</p>'
		);
	});

	it('keeps in the sent email every tag, style and attribute the editor stores, except the chip markup', () => {
		const { span, ...textAttributes } = TEXT_HTML_POLICY.attributes;
		expect(TEXT_HTML_POLICY.tags).toEqual(RAW_HTML_POLICY.tags);
		expect(TEXT_HTML_POLICY.styles).toEqual(RAW_HTML_POLICY.styles);
		expect(TEXT_HTML_POLICY.schemes).toEqual(RAW_HTML_POLICY.schemes);
		expect(TEXT_HTML_POLICY.schemesByTag).toEqual(RAW_HTML_POLICY.schemesByTag);
		expect(textAttributes).toEqual(RAW_HTML_POLICY.attributes);
		expect(span).toEqual(['data-variable', 'contenteditable']);
	});

	it('sends the formatting the editor produces unchanged', () => {
		const withoutChipMarkup = LEGITIMATE.replace(
			' contenteditable="false" data-variable="firstName"',
			''
		);
		expect(sanitizeRawHtml(LEGITIMATE)).toBe(withoutChipMarkup);
	});
});
