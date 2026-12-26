import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { htmlToPlainText } from '@owlat/shared/html';
import { getContrastRatio, renderEmailHtml } from '@owlat/email-renderer';
import { getPreheaderHtml } from '@owlat/email-renderer/preheader';
import { transformHtml, type TransformConfig } from '../transform';
import { footerText } from '../footer';

// transformHtml now HMAC-signs tracked links with UNSUBSCRIBE_SECRET (binding
// the redirect target to its emailSendId to defeat open redirects). Provide a
// deterministic secret so the link-tracking assertions exercise the signed path
// rather than the "no secret → leave untracked" fallback.
const ORIGINAL_UNSUB_SECRET = process.env['UNSUBSCRIBE_SECRET'];
beforeAll(() => {
	process.env['UNSUBSCRIBE_SECRET'] = 'test-unsubscribe-secret';
});
afterAll(() => {
	if (ORIGINAL_UNSUB_SECRET === undefined) delete process.env['UNSUBSCRIBE_SECRET'];
	else process.env['UNSUBSCRIBE_SECRET'] = ORIGINAL_UNSUB_SECRET;
});

describe('transformHtml — footer injection', () => {
	it('adds unsubscribe/preference footer when both URLs provided', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('Manage Preferences');
		expect(result).toContain('Unsubscribe');
		expect(result).toContain('href="https://example.com/preferences"');
		expect(result).toContain('href="https://example.com/unsubscribe"');
		expect(result).toContain('border-top:1px solid');
	});

	it('injects footer into body tag when present', () => {
		const html = '<html><body><p>Content</p></body></html>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('<body>');
		expect(result).toContain('</body>');
		expect(result).toContain('Manage Preferences');
		// Footer should be inside body, before closing tag
		const bodyEndIndex = result.indexOf('</body>');
		const footerIndex = result.indexOf('Manage Preferences');
		expect(footerIndex).toBeLessThan(bodyEndIndex);
	});

	it('injects footer to root when no body tag', () => {
		const html = '<p>Hello</p>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('Manage Preferences');
		expect(result).toContain('Unsubscribe');
	});

	it('does not add footer when only unsubscribe URL provided', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
		};

		const result = transformHtml(html, config);

		expect(result).not.toContain('Manage Preferences');
		expect(result).not.toContain('Unsubscribe');
	});

	it('does not add footer when only preference URL provided', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			preferenceUrl: 'https://example.com/preferences',
		};

		const result = transformHtml(html, config);

		expect(result).not.toContain('Manage Preferences');
		expect(result).not.toContain('Unsubscribe');
	});

	it('does not add footer when neither URL provided', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		expect(result).not.toContain('Manage Preferences');
		expect(result).not.toContain('Unsubscribe');
	});
});

describe('transformHtml — link tracking', () => {
	it('wraps regular http links', () => {
		const html = '<body><a href="https://example.com">Click</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="https://convex.site/t/c/send123/');
		expect(result).not.toContain('href="https://example.com"');
		// Signed format: /t/c/{id}/{encodedUrl}/{signature} — two segments after the id.
		expect(result).toMatch(/href="https:\/\/convex\.site\/t\/c\/send123\/[^/"]+\/[^/"]+"/);
	});

	it('leaves links untracked when no signing secret is configured', () => {
		const prev = process.env['UNSUBSCRIBE_SECRET'];
		delete process.env['UNSUBSCRIBE_SECRET'];
		try {
			const html = '<body><a href="https://example.com">Click</a></body>';
			const config: TransformConfig = {
				trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
			};
			const result = transformHtml(html, config);
			// No forgeable unsigned tracking link is emitted — the original href stays.
			expect(result).toContain('href="https://example.com"');
			expect(result).not.toContain('/t/c/');
		} finally {
			process.env['UNSUBSCRIBE_SECRET'] = prev;
		}
	});

	it('skips mailto: links', () => {
		const html = '<body><a href="mailto:test@example.com">Email</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="mailto:test@example.com"');
		expect(result).not.toContain('/t/c/');
	});

	it('skips tel: links', () => {
		const html = '<body><a href="tel:+1234567890">Call</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="tel:+1234567890"');
		expect(result).not.toContain('/t/c/');
	});

	it('skips # anchor links', () => {
		const html = '<body><a href="#section">Jump</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="#section"');
		expect(result).not.toContain('/t/c/');
	});

	it('skips javascript: links', () => {
		const html = '<body><a href="javascript:alert(1)">Alert</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="javascript:alert(1)"');
		expect(result).not.toContain('/t/c/');
	});

	it('skips javascript: links case insensitive', () => {
		const html = '<body><a href="JavaScript:alert(1)">Alert</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="JavaScript:alert(1)"');
		expect(result).not.toContain('/t/c/');
	});

	it('skips already-tracked /t/c/ links', () => {
		const html = '<body><a href="https://convex.site/t/c/other123/abc">Link</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		// Should keep original tracked link, not double-wrap
		expect(result).toContain('href="https://convex.site/t/c/other123/abc"');
		// Should not contain new tracking with send123
		const matches = result.match(/\/t\/c\//g);
		expect(matches?.length).toBe(1);
	});

	it('wraps both targets of an SVG link and keeps the attributes apart', () => {
		const html =
			'<svg><a xlink:href="https://old.example.com" href="https://new.example.com">x</a></svg>';

		const result = transformHtml(html, {
			trackedLinkBase: { siteUrl: 'https://track.example.com', emailSendId: 'send123' },
		});

		expect(result.match(/ xlink:href="https:\/\/track\.example\.com\/t\/c\//g)).toHaveLength(1);
		expect(result.match(/ href="https:\/\/track\.example\.com\/t\/c\//g)).toHaveLength(1);
	});

	it('wraps a link inside a template element', () => {
		const result = transformHtml(
			'<template><a href="https://example.com" data-no-track>a</a><a href="https://example.com">b</a></template>',
			{ trackedLinkBase: { siteUrl: 'https://track.example.com', emailSendId: 'send123' } }
		);

		expect(result).toContain('<a href="https://example.com">a</a>');
		expect(result.match(/\/t\/c\/send123\//g)).toHaveLength(1);
	});

	it('tracks multiple links independently', () => {
		const html =
			'<body><a href="https://example1.com">Link1</a><a href="https://example2.com">Link2</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		// Both links should be tracked
		const matches = result.match(/href="https:\/\/convex\.site\/t\/c\/send123\//g);
		expect(matches?.length).toBe(2);
	});

	it('does not track links when trackedLinkBase not provided', () => {
		const html = '<body><a href="https://example.com">Click</a></body>';
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		expect(result).toContain('href="https://example.com"');
		expect(result).not.toContain('/t/c/');
	});

	it('never wraps the footer links, even with tracking on', () => {
		const html = '<body><p>Content</p><a href="https://example.com/read">Read</a></body>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		// The opt-out must not depend on the tracking host, must not count as a
		// click, and its contact token must not land in click records.
		expect(result).toContain('href="https://example.com/unsubscribe"');
		expect(result).toContain('href="https://example.com/preferences"');
		expect(result.match(/\/t\/c\//g)).toHaveLength(1);
		expect(result).not.toContain('data-no-track');
	});

	it('leaves no data-no-track marker behind when tracking is off', () => {
		const result = transformHtml('<body><p>Content</p></body>', {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
		});
		expect(result).toContain('href="https://example.com/unsubscribe"');
		expect(result).not.toContain('data-no-track');
	});

	it('skips view-in-browser link from tracking', () => {
		const html = '<body><p>Hi</p></body>';
		const config: TransformConfig = {
			viewInBrowserUrl: 'https://archive.example.com/abc',
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		const result = transformHtml(html, config);

		// view-in-browser link should remain as-is, not tracked
		expect(result).toContain('href="https://archive.example.com/abc"');
		// data-no-track should be removed after the link is preserved
		expect(result).not.toContain('data-no-track');
	});
});

describe('transformHtml — tracking pixel', () => {
	it('injects 1x1 pixel at end of body', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/pixel.png',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('<img src="https://example.com/pixel.png"');
		expect(result).toContain('width="1"');
		expect(result).toContain('height="1"');
		expect(result).toContain('display:none');

		// Pixel should be before closing body tag
		const bodyEndIndex = result.indexOf('</body>');
		const pixelIndex = result.indexOf('<img src="https://example.com/pixel.png"');
		expect(pixelIndex).toBeLessThan(bodyEndIndex);
	});

	it('injects pixel to root when no body tag', () => {
		const html = '<p>Hello</p>';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/pixel.png',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('<img src="https://example.com/pixel.png"');
		expect(result).toContain('width="1"');
		expect(result).toContain('height="1"');
	});

	it('does not inject pixel when trackingPixelUrl not provided', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		expect(result).not.toContain('<img');
	});

	it('injects pixel with correct attributes', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/t/o/send123',
		};

		const result = transformHtml(html, config);

		expect(result).toMatch(
			/<img src="https:\/\/example\.com\/t\/o\/send123" width="1" height="1" alt="" style="[^"]*display:none[^"]*"/
		);
	});
});

describe('transformHtml — combined transformations', () => {
	it('applies all three transformations together', () => {
		const html = '<body><a href="https://example.com">Link</a></body>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
			trackingPixelUrl: 'https://convex.site/t/o/send123',
		};

		const result = transformHtml(html, config);

		// Footer present
		expect(result).toContain('Manage Preferences');
		expect(result).toContain('Unsubscribe');

		// The body link is tracked
		expect(result).toContain('https://convex.site/t/c/send123/');

		// Pixel present
		expect(result).toContain('<img src="https://convex.site/t/o/send123"');
	});

	it('handles complex HTML with all transformations', () => {
		const html = `
		<html>
		  <body>
			<h1>Newsletter</h1>
			<p>Check out <a href="https://blog.example.com">our blog</a>!</p>
			<p>Contact us at <a href="mailto:hello@example.com">hello@example.com</a></p>
		  </body>
		</html>
	  `;
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsubscribe',
			preferenceUrl: 'https://example.com/preferences',
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
			trackingPixelUrl: 'https://convex.site/t/o/send123',
		};

		const result = transformHtml(html, config);

		// Blog link tracked
		expect(result).toMatch(/href="https:\/\/convex\.site\/t\/c\/send123\/[^"]+"/);
		expect(result).not.toContain('href="https://blog.example.com"');

		// Mailto not tracked
		expect(result).toContain('href="mailto:hello@example.com"');

		// Footer present
		expect(result).toContain('Manage Preferences');

		// Pixel present
		expect(result).toContain('<img src="https://convex.site/t/o/send123"');
	});

	it('applies no transformations when config is empty', () => {
		const html = '<body><a href="https://example.com">Link</a></body>';
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		// Link unchanged
		expect(result).toContain('href="https://example.com"');
		expect(result).not.toContain('/t/c/');

		// No footer
		expect(result).not.toContain('Manage Preferences');

		// No pixel
		expect(result).not.toContain('<img');
	});

	it('preserves HTML structure', () => {
		const html = `<!DOCTYPE html>
<html>
<head><title>Test</title></head>
<body>
  <div class="container">
	<p>Content</p>
  </div>
</body>
</html>`;
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		expect(result).toContain('<html>');
		expect(result).toContain('<head>');
		expect(result).toContain('<title>Test</title>');
		expect(result).toContain('<body>');
		expect(result).toContain('<div class="container">');
	});

	it('handles order of operations correctly', () => {
		const html = '<body><p>Original content</p></body>';
		const config: TransformConfig = {
			unsubscribeUrl: 'https://example.com/unsub',
			preferenceUrl: 'https://example.com/prefs',
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
			trackingPixelUrl: 'https://convex.site/t/o/send123',
		};

		const result = transformHtml(html, config);

		// Footer should appear before pixel (footer added first, pixel added last)
		const footerIndex = result.indexOf('Manage Preferences');
		const pixelIndex = result.indexOf('<img src="https://convex.site/t/o/send123"');
		expect(footerIndex).toBeLessThan(pixelIndex);

		// Both should be inside body tag
		const bodyEndIndex = result.indexOf('</body>');
		expect(footerIndex).toBeLessThan(bodyEndIndex);
		expect(pixelIndex).toBeLessThan(bodyEndIndex);
	});
});

describe('transformHtml — view-in-browser injection', () => {
	it('prepends view-in-browser link at top of body', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {
			viewInBrowserUrl: 'https://archive.example.com/abc',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('href="https://archive.example.com/abc"');
		expect(result).toContain('View in browser');

		// View in browser should be before the original content
		const viewIndex = result.indexOf('View in browser');
		const helloIndex = result.indexOf('<p>Hello');
		expect(viewIndex).toBeLessThan(helloIndex);
	});

	const viewInBrowserUrl = 'https://archive.example.com/abc';

	it('puts the link between the preheader with its filler and the content', () => {
		const result = transformHtml(
			`<html><body>${getPreheaderHtml('Spring sale & more')}<center><p>Hello</p></center></body></html>`,
			{ viewInBrowserUrl }
		);

		const [beforeLink = '', afterLink = ''] = result.split(/<table[^>]*class="body-bg"/);
		expect(htmlToPlainText(beforeLink)).toMatch(/^Spring sale & more/);
		expect(beforeLink).toContain('</span></div>');
		expect(afterLink).toContain('<center><p>Hello</p></center>');
		// The author's preview text stays the only one.
		expect(result.match(/mso-hide:all/g)).toHaveLength(1);
	});

	it('recognizes a stored preheader whose styles are spelled differently', () => {
		const result = transformHtml(
			`<body>
	<!-- preview --><div style="max-height: 0; DISPLAY : None !important">Spring sale</div>
	<!--[if mso]><table><tr><td><![endif]--><p>Hello</p><!--[if mso]></td></tr></table><![endif]--></body>`,
			{ viewInBrowserUrl }
		);

		expect(htmlToPlainText(result)).toBe('Spring sale View in browser Hello');
		// The link must not land inside the table only Outlook opens.
		expect(result.indexOf('View in browser')).toBeLessThan(result.indexOf('<!--[if mso]><table>'));
	});

	it('previews the opening text of an email without a preheader', () => {
		const result = transformHtml(
			`<body><center><h1>Hi <b>Jo</b>, it&rsquo;s &lt;here&gt;</h1><p>${'\u{1F600}'.repeat(400)}</p></center></body>`,
			{ viewInBrowserUrl }
		);

		const opening = 'Hi Jo, it\u2019s &lt;here&gt; ';
		expect(result).toMatch(
			new RegExp(`<body><div style="display:none[^>]*>${opening}(?:\u{1F600}){131}</div>`, 'u')
		);
		expect(result.indexOf('View in browser')).toBeLessThan(result.indexOf('<center>'));
	});

	it('keeps table cells apart in the preview of an email without a preheader', () => {
		const result = transformHtml(
			'<body><table><tr><th>Home</th><td>Shop</td><td>About</td></tr></table></body>',
			{ viewInBrowserUrl }
		);

		expect(result).toMatch(/<body><div style="display:none[^>]*>Home Shop About<\/div>/);
	});

	it('adds no preview line to an email without any text', () => {
		const result = transformHtml('<body><img src="https://example.com/a.png"></body>', {
			viewInBrowserUrl,
		});

		expect(result).toMatch(/<body><table[^>]*class="body-bg"/);
	});

	it('prepends view-in-browser to root when no body tag', () => {
		const html = '<p>Hello</p>';
		const config: TransformConfig = {
			viewInBrowserUrl: 'https://archive.example.com/abc',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('View in browser');
	});

	it('does not inject view-in-browser when not configured', () => {
		const html = '<body><p>Hello</p></body>';
		const config: TransformConfig = {};

		const result = transformHtml(html, config);

		expect(result).not.toContain('View in browser');
	});
});

describe('transformHtml — edge cases', () => {
	it('handles empty HTML', () => {
		const html = '';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/pixel.png',
		};

		const result = transformHtml(html, config);

		expect(result).toContain('<img');
	});

	it('handles malformed HTML', () => {
		const html = '<body><p>Unclosed paragraph<div>Content</body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		// Should not throw error
		expect(() => transformHtml(html, config)).not.toThrow();
	});

	it('handles HTML with multiple body tags', () => {
		const html = '<body><p>First</p></body><body><p>Second</p></body>';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/pixel.png',
		};

		const result = transformHtml(html, config);

		// Should inject into first body tag
		expect(result).toContain('<img');
	});

	it('handles links without href attribute', () => {
		const html = '<body><a>No href</a></body>';
		const config: TransformConfig = {
			trackedLinkBase: { siteUrl: 'https://convex.site', emailSendId: 'send123' },
		};

		// Should not throw error
		expect(() => transformHtml(html, config)).not.toThrow();
	});

	it('handles HTML comments with </body> in them', () => {
		const html = '<body><p>Content</p><!-- This comment has </body> in it --></body>';
		const config: TransformConfig = {
			trackingPixelUrl: 'https://example.com/pixel.png',
		};

		const result = transformHtml(html, config);

		// Pixel should be injected at the real end of body, not in comment
		expect(result).toContain('<img');
	});
});

describe('transformHtml — footer sender address and language', () => {
	const urls = {
		unsubscribeUrl: 'https://app.example/unsubscribe?token=t',
		preferenceUrl: 'https://app.example/preferences?token=p',
	};

	it('shows the postal address above the links when one is set', () => {
		const result = transformHtml('<body><p>Hi</p></body>', {
			...urls,
			senderAddress: 'Northwind <GmbH>\n1 Example Street\n12345 Example City',
		});
		expect(result).toContain('Northwind &lt;GmbH&gt;<br>1 Example Street<br>12345 Example City');
		expect(result.indexOf('12345 Example City')).toBeLessThan(result.indexOf('Unsubscribe'));
	});

	const ENGLISH = ['Manage Preferences', 'Unsubscribe', 'View in browser'] as const;

	it.each([
		['en', ENGLISH],
		['de-AT', ['Einstellungen verwalten', 'Abmelden', 'Im Browser ansehen']],
		['fr', ['Gérer mes préférences', 'Se désabonner', 'Voir dans le navigateur']],
		['fr-CA', ['Gérer mes préférences', 'Se désabonner', 'Voir dans le navigateur']],
		['es', ['Gestionar preferencias', 'Darse de baja', 'Ver en el navegador']],
		['it', ['Gestisci preferenze', 'Annulla iscrizione', 'Visualizza nel browser']],
		['NL', ['Voorkeuren beheren', 'Uitschrijven', 'Bekijk in browser']],
		['pt_BR', ['Alterar preferências', 'Cancelar inscrição', 'Ver no navegador']],
		['pl', ENGLISH],
		['constructor', ENGLISH],
		[undefined, ENGLISH],
	] as const)(
		'labels the links of a %s body in its language, in html and text/plain',
		(footerLanguage, [managePreferences, unsubscribe, viewInBrowser]) => {
			const html = transformHtml('<body></body>', {
				...urls,
				viewInBrowserUrl: 'https://app.example/archive?token=a',
				...(footerLanguage !== undefined ? { footerLanguage } : {}),
			});
			expect(html).toContain(`>${managePreferences}</a>`);
			expect(html).toContain(`>${unsubscribe}</a>`);
			expect(html).toContain(`>${viewInBrowser}</a>`);
			if (managePreferences !== ENGLISH[0]) expect(html).not.toContain('Unsubscribe');

			const text = footerText({ ...urls, language: footerLanguage });
			expect(text).toBe(
				`${managePreferences}: ${urls.preferenceUrl}\n${unsubscribe}: ${urls.unsubscribeUrl}`
			);
		}
	);
});

describe('transformHtml — the language of the added links', () => {
	it.each([
		['de-AT', 'de'],
		['pt_BR', 'pt'],
		['pl', 'en'],
		[undefined, 'en'],
	])('is declared on them: a %s body has %s labels', (footerLanguage, lang) => {
		const html = transformHtml('<body></body>', {
			viewInBrowserUrl: 'https://app.example/archive?token=a',
			unsubscribeUrl: 'https://app.example/unsubscribe?token=t',
			preferenceUrl: 'https://app.example/preferences?token=p',
			...(footerLanguage ? { footerLanguage } : {}),
		});
		expect(html.match(/<a [^>]*>/g)!.map((tag) => / lang="([^"]*)"/.exec(tag)?.[1])).toEqual([
			lang,
			lang,
			lang,
		]);
	});
});

describe('transformHtml — the added sections take the look of the email', () => {
	const config: TransformConfig = {
		viewInBrowserUrl: 'https://app.example/archive?token=a',
		unsubscribeUrl: 'https://app.example/unsubscribe?token=t',
		preferenceUrl: 'https://app.example/preferences?token=p',
	};
	const FONT = `Georgia, 'Times New Roman', serif`;
	const rendered = (backgroundColor: string) =>
		renderEmailHtml([{ id: 'd1', type: 'divider', content: {} } as never], {
			theme: { backgroundColor, fontFamily: FONT, baseWidth: 640 },
			preheaderText: 'Hello',
		});
	/** What version 1 of the renderer wrote, as it wrote it. */
	const versionOne = (backgroundColor: string) =>
		`<!DOCTYPE html><html><head></head><body style="margin:0;padding:0;background-color:${backgroundColor}"><center><table width="100%" style="background-color:${backgroundColor}"><tr><td align="center"><div class="owlat-wrap" style="max-width:640px;margin:0 auto"><table width="100%"><tr><td style="padding:16px 24px 16px 24px;font-family:${FONT}">Hi</td></tr></table></div></td></tr></table></center></body></html>`;

	/** The first and the last table of the body: the two sections a send adds. */
	const sections = (html: string) => {
		const tables = html.split(/(?=<table[^>]* class="body-bg")/);
		return [
			tables.find((table) => table.includes('View in browser')) ?? '',
			tables.find((table) => table.includes('Unsubscribe')) ?? '',
		] as const;
	};

	it.each([
		['a light theme', rendered('#fafafa'), '#fafafa'],
		['a dark theme', rendered('#101820'), '#101820'],
		['a theme with a named colour', rendered('navy'), '#000080'],
		['a see-through theme', rendered('rgba(0,0,0,0.8)'), '#333333'],
		['stored version 1 HTML', versionOne('#101820'), '#101820'],
	])('sets them in the font, width and background of %s', (_name, html, background) => {
		for (const section of sections(transformHtml(html, config))) {
			expect(section).toContain(`style="background-color:${background}"`);
			expect(section).toContain('max-width:640px');
			expect(section).toContain('<!--[if mso]><table width="640"');
			expect(section).toContain(`font-family:${FONT}`);
			const colors = [...section.matchAll(/[;"]color:(#[0-9a-f]{6})/g)].map((match) => match[1]!);
			expect(colors.length).toBeGreaterThanOrEqual(2);
			for (const color of colors) {
				expect(getContrastRatio(color, background)).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it('falls back to the default look for HTML without a theme', () => {
		for (const section of sections(transformHtml('<p>Hello</p>', config))) {
			expect(section).toContain('style="background-color:#ffffff"');
			expect(section).toContain('max-width:600px');
			expect(section).toContain('font-family:Arial, sans-serif');
		}
	});
});

describe('transformHtml — the instance’s own subscription links', () => {
	const env = {
		SITE_URL: process.env['SITE_URL'],
		CONVEX_SITE_URL: process.env['CONVEX_SITE_URL'],
	};
	beforeAll(() => {
		process.env['SITE_URL'] = 'https://app.example/';
		process.env['CONVEX_SITE_URL'] = 'https://convex.example';
	});
	afterAll(() => {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const tracked: TransformConfig = {
		trackedLinkBase: { siteUrl: 'https://track.example', emailSendId: 'send1' },
	};

	it('leaves an unsubscribe or preference link the author wrote unwrapped', () => {
		const html = [
			'<a href="https://app.example/unsubscribe?token=abc">Leave</a>',
			'<a href="https://APP.example/preferences">Settings</a>',
			'<a href="https://convex.example/unsub/abc">One click</a>',
			'<a href="https://convex.example/prefs/verify/abc">Prefs</a>',
		].join('');
		const result = transformHtml(`<body>${html}</body>`, tracked);
		expect(result).not.toContain('/t/c/');
		expect(result).toContain('href="https://app.example/unsubscribe?token=abc"');
	});

	it('still tracks other links on the same hosts and on lookalike paths', () => {
		const html = [
			'<a href="https://app.example/unsubscribe-later">a</a>',
			'<a href="https://app.example/pricing">b</a>',
			'<a href="https://other.example/unsubscribe">c</a>',
		].join('');
		const result = transformHtml(`<body>${html}</body>`, tracked);
		expect(result.match(/\/t\/c\//g)).toHaveLength(3);
	});
});
