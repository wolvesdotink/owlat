import { describe, it, expect } from 'vitest';
import { scanHomoglyphs, deconfuse } from '../content/homoglyphs.js';
import { decodeLabel } from '../content/punycode.js';
import { scanSenderImpersonation } from '../content/senderImpersonation.js';
import { scanContent } from '../content/index.js';

/** Each domain in Unicode and in the punycode a browser or a mail header writes. */
const LOOKALIKES = [
	['p\u0430ypal.com', 'xn--pypal-4ve.com'],
	['g\u043e\u043egle.com', 'xn--ggle-55da.com'],
	// No Latin letter at all: only the name it spells gives it away.
	['\u0430\u0440\u0440\u04cf\u0435.com', 'xn--80ak6aa92e.com'],
	[
		'login.\u0440\u0430\u0443\u0440\u0430\u04cf-help.example',
		'login.xn---help-3vea0kb3a65m.example',
	],
	['payp\u00e1l.com', 'xn--paypl-0qa.com'],
	['\u03b2eta.example', 'xn--eta-rxc.example'],
] as const;

const HONEST = [
	['müller.example', 'xn--mller-kva.example'],
	['bücher-straße.example', 'xn--bcher-strae-46a18a.example'],
	['καλημέρα.example', 'xn--ixahbwnhi5b.example'],
	['пример.рф', 'xn--e1afmkfd.xn--p1ai'],
	// Every letter has a Latin look-alike, but the word is an ordinary one.
	['рука.com', 'xn--80atrm.com'],
	['iphone-ремонт.рф', 'xn--iphone--ehg7dkkv4a.xn--p1ai'],
	['例え.jp', 'xn--r8jz45g.jp'],
	['ラーメンshop.jp', 'xn--shop-kt4cvb3d8c.jp'],
	['example.com', 'example.com'],
] as const;

describe('homoglyph detection', () => {
	describe('scanHomoglyphs', () => {
		it('returns empty for normal ASCII URLs', () => {
			const flags = scanHomoglyphs([
				{ href: 'https://google.com', text: 'Google' },
				{ href: 'https://example.com', text: 'Click here' },
			]);

			expect(flags).toHaveLength(0);
		});

		it('detects Cyrillic characters in domain', () => {
			// "gооgle.com" with Cyrillic о (U+043E) instead of Latin o
			const domain = 'g\u043E\u043Egle.com';
			const flags = scanHomoglyphs([{ href: `https://${domain}/search`, text: 'Search' }]);

			expect(flags.length).toBeGreaterThan(0);
			expect(flags[0]!.type).toBe('homoglyph_spoofing');
			expect(flags[0]!.severity).toBe('high');
		});

		it('detects Cyrillic "с" (U+0441) mimicking Latin "c"', () => {
			const domain = 'fa\u0441ebook.com';
			const flags = scanHomoglyphs([{ href: `https://${domain}`, text: 'Facebook' }]);

			expect(flags.length).toBeGreaterThan(0);
		});

		it('detects confusable characters in link text that looks like a domain', () => {
			// Link text "pаypal.com" with Cyrillic а, linking to evil site
			const text = 'p\u0430ypal.com';
			const flags = scanHomoglyphs([{ href: 'https://evil-site.example.com', text }]);

			expect(
				flags.some(
					(f) =>
						f.type === 'homoglyph_spoofing' && f.description.toLowerCase().includes('link text') // Should mention it's the link text
				)
			).toBe(true);
		});

		it.each(LOOKALIKES)('flags %s the same as %s, in every place', (unicode, punycode) => {
			for (const domain of [unicode, punycode, punycode.toUpperCase()]) {
				const [link, ...others] = scanHomoglyphs([{ href: `https://${domain}/x`, text: '' }]);
				expect(link).toMatchObject({ type: 'homoglyph_spoofing', severity: 'high' });
				expect(others).toEqual([]);
				expect(
					scanHomoglyphs([{ href: 'https://example.com', text: `see https://${domain}/x` }])
				).toMatchObject([{ type: 'homoglyph_spoofing', severity: 'high' }]);
				expect(scanSenderImpersonation(`A <a@${domain}>`)).toMatchObject([
					{ type: 'sender_impersonation', severity: 'high' },
				]);
			}
		});

		it.each([
			'https://user@xn--pypal-4ve.com/',
			'https://user:secret@p\u0430ypal.com:8443/',
			'https://@\u0430\u0440\u0440\u04cf\u0435.com/',
			'https://p&#1072;ypal.com/',
			'https://p%d0%b0ypal.com/50%',
			'https://xn--pypal-4ve%2ecom/#%',
			'https://a%2fb@p\u0430ypal.com/',
			'https:///xn--pypal-4ve.com/',
			'https:\\\\xn--pypal-4ve.com/',
			'https://xn--pypal-4&#9;ve.com/',
			'https://xn--pypal-4&#X9;ve.com/',
			'https://xn--pypal-4&Tab;ve.com/',
			'https://p&#X430;ypal.com/',
			'https://p&#1072ypal.com/',
			'//xn--pypal-4ve.com/',
			'\\\\p\u0430ypal.com/',
			// Letters that look Latin only as capitals, and only in lower case.
			'https://\u0410\u0420\u0420\u04c0\u0415.com/',
			// No browser opens it, but people read it.
			'https://p\u0430ypal.com:port/',
		])('finds the host in %s', (href) => {
			expect(scanHomoglyphs([{ href, text: '' }])).toHaveLength(1);
		});

		it.each([
			// A user name before the host.
			'https://p\u0430ypal.com%2f@example.com/',
			// A character that is no Cyrillic letter, and a reference that stands for text.
			'https://p&#66608;ypal.com/',
			'https://example.com/&amp;#1072;',
			'/p\u0430ypal.com/',
			'mailto:a@example.com',
		])('finds nothing in %s', (href) => {
			expect(scanHomoglyphs([{ href, text: '' }])).toEqual([]);
		});

		it('judges a link in the text that the HTML only names before its host', () => {
			const html = '<a href="https://p\u0430ypal.com%2f@example.com/">x</a>';
			const { flags } = scanContent('Hello', html, { plainText: 'https://xn--pypal-4ve.com/' });
			expect(flags.filter(({ type }) => type === 'homoglyph_spoofing')).toHaveLength(1);
		});

		it.each([
			'\u0410\u0420\u0420\u04c0\u0415.com',
			'p&#1072;ypal.com',
			'p&#X430;ypal.com',
			'[xn--pypal-4ve.com]',
			'\u201cxn--pypal-4ve.com\u201d',
			'p\u0430ypal\uff0ecom',
		])('finds the domain in the link text %s', (text) => {
			expect(scanHomoglyphs([{ href: 'https://example.com', text }])).toHaveLength(1);
		});

		it.each(HONEST)('leaves %s and %s alone, in every place', (unicode, punycode) => {
			for (const domain of [unicode, punycode]) {
				const html = `<a href="https://${domain}/x">${domain}</a>`;
				expect(scanContent('Hello', html, { from: `A <a@${domain}>` }).flags).toEqual([]);
			}
		});

		it.each(['xn--pypal-4ve.com', 'xn--paypl-0qa.com'])('says what %s reads as', (domain) => {
			const [flag] = scanHomoglyphs([{ href: `https://${domain}`, text: '' }]);
			expect(flag!.description).toContain('reads as "paypal.com"');
		});

		it('ignores a sentence in another script that ends in a dot', () => {
			const text = 'Подробнее о сервисе. Читать далее';
			expect(scanHomoglyphs([{ href: 'https://example.com', text }])).toEqual([]);
		});

		it('ignores link text without dots (non-domain-like)', () => {
			// Cyrillic in non-domain text should be ignored
			const text = 'Привет мир'; // "Hello world" in Russian
			const flags = scanHomoglyphs([{ href: 'https://example.com', text }]);

			// Should not flag — text doesn't look like a domain
			expect(flags).toHaveLength(0);
		});

		it('handles malformed URLs gracefully', () => {
			const flags = scanHomoglyphs([
				{ href: 'not-a-url', text: 'Click' },
				{ href: '', text: 'Empty' },
			]);

			// Should not throw, just skip
			expect(flags).toHaveLength(0);
		});
	});

	describe('decodeLabel', () => {
		it.each([
			['xn--mller-kva', 'müller'],
			['XN--e1afmkfd', 'пример'],
			['xn--r8jz45g', '例え'],
			['xn--ls8h', '\u{1f4a9}'],
		])('decodes %s', (label, decoded) => {
			expect(decodeLabel(label)).toBe(decoded);
		});

		it.each([
			'example',
			'xn--',
			'xn--a!b',
			'xn--99999999999',
			// Not ASCII, half a surrogate pair, and longer than a label may be.
			'xn--m\u00fcller-kva',
			'xn--ib9b',
			`xn--${'a'.repeat(60)}`,
		])('leaves %s as it is', (label) => {
			expect(decodeLabel(label)).toBe(label);
		});
	});

	describe('deconfuse', () => {
		it('converts Cyrillic lookalikes to Latin', () => {
			// "gооgle" with Cyrillic о → "google"
			const input = 'g\u043E\u043Egle';
			expect(deconfuse(input)).toBe('google');
		});

		it('preserves pure Latin text', () => {
			expect(deconfuse('hello world')).toBe('hello world');
		});

		it('converts mixed Cyrillic/Latin', () => {
			// "pаypаl" with Cyrillic а (U+0430) → "paypal"
			const input = 'p\u0430yp\u0430l';
			expect(deconfuse(input)).toBe('paypal');
		});

		it('converts Greek lookalikes', () => {
			// "Αpple" with Greek Alpha → "Apple"
			const input = '\u0391pple';
			expect(deconfuse(input)).toBe('Apple');
		});
	});
});
