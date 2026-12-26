import { describe, expect, it } from 'vitest';
import { sanitizeRawHtml } from '@owlat/email-renderer/sanitize';
import { sanitizePostboxComposerHtml, sanitizePostboxHtml } from '../postboxSanitizeHtml';

describe('sanitizePostboxHtml', () => {
	it('drops <script> tags', () => {
		const out = sanitizePostboxHtml('<p>Hi</p><script>alert(document.cookie)</script>');
		expect(out).not.toContain('<script');
		expect(out).not.toContain('alert(');
		expect(out).toContain('<p>Hi</p>');
	});

	it('strips inline on* event handlers', () => {
		const out = sanitizePostboxHtml('<img src="x" onerror="alert(1)" alt="a">');
		expect(out).not.toContain('onerror');
		expect(out).not.toContain('alert(1)');
	});

	it('keeps benign markup and safe links', () => {
		const input = '<p><strong>Best,</strong><br><a href="https://example.com">Marcel</a></p>';
		const out = sanitizePostboxHtml(input);
		expect(out).toContain('<strong>Best,</strong>');
		expect(out).toContain('<br');
		expect(out).toContain('href="https://example.com"');
		expect(out).toContain('Marcel');
	});
});

describe('what the composer and the signature list show', () => {
	it.each([
		'<div style="border-left:3px solid #ccc;letter-spacing:1px">x</div>',
		'<table style="border-collapse:collapse" background="https://example.com/a.png"><tr><td>x</td></tr></table>',
		'<p dir="rtl"><font color="#cc0000"><s>9</s> 7</font></p>',
		'<pre style="white-space:pre-wrap;margin:0;">a</pre>',
		'<p style="margin:-8px 0;white-space:break-spaces">x</p>',
		'<img src="data:image/png;base64,iVBORw0KGgo=" alt="logo">',
		'<div style="background-image:url(cid:bg)">x</div>',
		'<div style="background:url(javascript:alert(1))">x</div>',
		'<div style="position:fixed;top:0">x</div>',
	])('is what the mail goes out with: %s', (html) => {
		const sent = sanitizeRawHtml(html);
		expect(sanitizePostboxComposerHtml(html)).toBe(sent);
		expect(sanitizePostboxHtml(html)).toBe(sent);
	});

	it('keeps no id or class that the app itself could know', () => {
		for (const sanitize of [sanitizePostboxComposerHtml, sanitizePostboxHtml]) {
			expect(sanitize('<p id="app" class="fixed inset-0">x</p>')).toBe('<p>x</p>');
		}
	});

	it('keeps the marks of the composer itself in the composer only', () => {
		const html =
			'<div data-postbox-signature="true">Ada</div>' +
			'<div class="gmail_quote owlat_selected_quote">x</div>' +
			'<img data-inline-cid="a@owlat.inline" src="blob:https://app.example.com/1" />';
		expect(sanitizePostboxComposerHtml(html)).toBe(html);
		expect(sanitizePostboxHtml(html)).toBe('<div>Ada</div><div class="gmail_quote">x</div><img />');
	});
});
