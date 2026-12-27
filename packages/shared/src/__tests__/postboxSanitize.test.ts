import sanitizeHtml from 'sanitize-html';
import { describe, it, expect } from 'vitest';
import { POSTBOX_SANITIZE_CONFIG } from '../postboxSanitize';

/**
 * M1 coverage: confirm `data:` URIs are stripped from CSS background-image
 * (only `cid:` and `http(s):` schemes are kept), and that script tags / event
 * handlers / dangerous href schemes remain blocked.
 *
 * sanitize-html doesn't expose a "value too long" callback, so the
 * size-cap defense lives at the save boundary in mail/signatures.ts.
 */

function clean(html: string): string {
	return sanitizeHtml(html, POSTBOX_SANITIZE_CONFIG);
}

describe('POSTBOX_SANITIZE_CONFIG background-image', () => {
	it('strips data: URIs in CSS background-image', () => {
		const dirty = '<div style="background-image: url(data:image/png;base64,AAAA)">x</div>';
		const out = clean(dirty);
		expect(out).not.toContain('data:image/png');
	});

	it('keeps https URLs in background-image', () => {
		const dirty = '<div style="background-image: url(https://example.com/bg.png)">x</div>';
		const out = clean(dirty);
		expect(out).toContain('https://example.com/bg.png');
	});

	it('keeps cid: URLs (inline attachments)', () => {
		const dirty = '<div style="background-image: url(cid:bg1)">x</div>';
		const out = clean(dirty);
		expect(out).toContain('cid:bg1');
	});

	it('still strips javascript: in href', () => {
		const dirty = '<a href="javascript:alert(1)">x</a>';
		const out = clean(dirty);
		expect(out.toLowerCase()).not.toContain('javascript:');
	});

	it('still strips script tags', () => {
		const dirty = '<p>hi<script>alert(1)</script></p>';
		const out = clean(dirty);
		expect(out).not.toContain('<script');
	});

	it('still strips event-handler attributes', () => {
		const dirty = '<img src="https://x/x.png" onerror="alert(1)">';
		const out = clean(dirty);
		expect(out.toLowerCase()).not.toContain('onerror');
	});

	it('keeps where a numbered list counts on, as a positive number only', () => {
		const html = '<ol start="3"><li>x</li></ol>';
		expect(clean(html)).toBe(html);
		for (const start of ['0', '-1', '1e3', 'javascript:alert(1)', '']) {
			expect(clean(`<ol start="${start}"><li>x</li></ol>`)).toBe('<ol><li>x</li></ol>');
		}
	});
});

describe('POSTBOX_SANITIZE_CONFIG and the styling Owlat itself writes', () => {
	it.each([
		// The bar beside a quote, and a plain-text original inside it.
		'<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #cccccc;padding-left:1ex;color:#555555">x</blockquote>',
		'<pre style="white-space:pre-wrap;font-family:inherit;margin:0">a\n  b</pre>',
		// The line and the tables of a design.
		'<td style="border-top:2px dashed rgb(196, 120, 90)">x</td>',
		'<table style="border-collapse:separate"><tr><td>x</td></tr></table>',
		'<td style="font-size:0;line-height:0"><div style="line-height:normal">x</div></td>',
		'<div style="word-break:break-word;word-wrap:anywhere;overflow-wrap:anywhere">x</div>',
		'<p style="letter-spacing:-1px">x</p>',
		'<a style="letter-spacing:2px;text-transform:uppercase">x</a>',
		'<table><tr><td style="min-height:240px">x</td></tr></table>',
		// A struck-out word, and the direction a mail's text runs in.
		'<div dir="auto"><s>9</s> 7</div>',
	])('keeps %s', (html) => {
		const shown = html.startsWith('<td') ? `<table><tr>${html}</tr></table>` : html;
		expect(clean(shown)).toBe(shown);
	});

	it.each([
		'border-left:1px solid url(https://example.com/a.png)',
		'border-top:url(x) 1px solid',
		'border-left:1px solid var(--x, image-set("https://example.com/a.png" 1x))',
		'border-left:1px solid\nurl(a.png)',
		'border-left:1px solid var(--x, image-set(a.png 1x))',
		'border-bottom:expression(alert(1))',
		'border-bottom:1px\nexpression(alert(1))',
		'border-right:1px solid rgb(url(a.png))',
		'border-collapse:url(x)',
		'white-space:nowrap',
		'position:fixed',
		'float:left',
		'margin-left:1px;transform:scale(9)',
	])('takes no address and nothing that moves a box: %s', (style) => {
		const out = clean(`<div style="${style.replace(/"/g, '&quot;')}">x</div>`);
		expect(out).not.toMatch(/url|image-set|expression|nowrap|position|float|transform/);
	});
});
