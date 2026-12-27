import { describe, it, expect } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderEmailHtml } from '../renderer';
import { escapeJsonValue } from '../sanitize';
import type { GmailAnnotations, GmailDiscountOffer, GmailPromotionCard } from '../types';

/**
 * Regression tests for JSON-in-HTML embedding hardening.
 *
 * (1) Gmail JSON-LD annotations are serialized inside a
 *     `<script type="application/ld+json">` element, in the structure Google
 *     documents. A user-controlled value
 *     containing `</script>` must not close the element early (stored XSS in
 *     the public archive).
 * (2) The repeat-block placeholder substitution re-parses JSON after merging
 *     per-recipient values. A raw control char in a value must not throw out
 *     of renderEmailHtml and fail that recipient.
 */

const extractLdJson = (html: string): string | undefined => {
	const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
	return m?.[1];
};

const annotate = (gmailAnnotations: GmailAnnotations) => {
	const warnings: string[] = [];
	const html = renderEmailHtml([], { gmailAnnotations, onWarning: (w) => warnings.push(w) });
	const json = extractLdJson(html);
	return { html, warnings, objects: json === undefined ? undefined : JSON.parse(json) };
};

const card = (n: number, extra: Partial<GmailPromotionCard> = {}): GmailPromotionCard => ({
	image: `https://www.example.com/${n}.png`,
	url: `https://www.example.com/deals/${n}`,
	...extra,
});

// The expected objects are the examples of Google's "Build email annotations"
// page, so they are written out instead of being derived from the input.
describe('Gmail Promotions annotations follow the documented markup', () => {
	it('writes a deal annotation', () => {
		const { html, warnings } = annotate({
			discountOffer: {
				description: '20% off',
				discountCode: '20TODAY',
				availabilityStarts: '2028-08-24T18:44:37-07:00',
				availabilityEnds: '2028-09-23T18:44:37-07:00',
			},
		});
		const head = html.slice(0, html.indexOf('</head>'));
		expect(head).toContain(
			'<script type="application/ld+json">[{"@context":"http://schema.org/","@type":"DiscountOffer","description":"20% off","discountCode":"20TODAY","availabilityStarts":"2028-08-24T18:44:37-07:00","availabilityEnds":"2028-09-23T18:44:37-07:00"}]</script>'
		);
		expect(warnings).toEqual([]);
	});

	it('writes a deal card', () => {
		const { objects, warnings } = annotate({
			discountOffer: {
				description: '25% off',
				discountCode: 'MAY2028',
				availabilityStarts: '2028-05-01T00:00:00-07:00',
				availabilityEnds: '2028-05-31T23:59:59-07:00',
				freeShippingDescription: 'Free shipping on orders over $50',
				offerPageUrl: 'https://www.example.com/may-sale',
				merchantHomepageUrl: 'https://www.example.com',
			},
		});
		expect(objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'DiscountOffer',
				description: '25% off',
				discountCode: 'MAY2028',
				availabilityStarts: '2028-05-01T00:00:00-07:00',
				availabilityEnds: '2028-05-31T23:59:59-07:00',
				freeShippingDescription: 'Free shipping on orders over $50',
				offerPageUrl: 'https://www.example.com/may-sale',
				merchantHomepageUrl: 'https://www.example.com',
			},
		]);
		expect(warnings).toEqual([]);
	});

	it('writes a single image preview, without a position', () => {
		const { objects, warnings } = annotate({
			promotionCards: [
				{
					image: 'https://www.example.com/running-shoes.png',
					url: 'https://www.example.com/deals/running-shoes',
					headline: 'Lightweight running shoes',
					price: 100,
					priceCurrency: 'USD',
					discountValue: 20,
				},
			],
		});
		expect(objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/running-shoes.png',
				url: 'https://www.example.com/deals/running-shoes',
				headline: 'Lightweight running shoes',
				price: 100,
				priceCurrency: 'USD',
				discountValue: 20,
			},
		]);
		expect(warnings).toEqual([]);
	});

	it('writes a product carousel with a deal badge', () => {
		const { objects, warnings } = annotate({
			discountOffer: {
				description: '20% off sitewide',
				discountCode: '20TODAY',
				availabilityStarts: '2028-08-24T18:44:37-07:00',
				availabilityEnds: '2028-09-23T18:44:37-07:00',
			},
			promotionCards: [
				{
					image: 'https://www.example.com/socks-striped.png',
					url: 'https://www.example.com/deals/socks-striped',
					headline: 'Striped crew socks',
					price: 15,
					priceCurrency: 'USD',
					discountValue: 3,
				},
				{
					image: 'https://www.example.com/socks-polka.png',
					url: 'https://www.example.com/deals/socks-polka',
					headline: 'Polka dot ankle socks',
					price: 12,
					priceCurrency: 'USD',
					discountValue: 2.4,
				},
			],
		});
		expect(objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'DiscountOffer',
				description: '20% off sitewide',
				discountCode: '20TODAY',
				availabilityStarts: '2028-08-24T18:44:37-07:00',
				availabilityEnds: '2028-09-23T18:44:37-07:00',
			},
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/socks-striped.png',
				url: 'https://www.example.com/deals/socks-striped',
				headline: 'Striped crew socks',
				price: 15,
				priceCurrency: 'USD',
				discountValue: 3,
				position: 1,
			},
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/socks-polka.png',
				url: 'https://www.example.com/deals/socks-polka',
				headline: 'Polka dot ankle socks',
				price: 12,
				priceCurrency: 'USD',
				discountValue: 2.4,
				position: 2,
			},
		]);
		expect(warnings).toEqual([]);
	});

	it('names the logo on an Organization', () => {
		expect(annotate({ logo: 'https://www.example.com/logo.png' }).objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'Organization',
				logo: 'https://www.example.com/logo.png',
			},
		]);
	});
});

describe('Gmail Promotions annotations leave out what Gmail does not accept', () => {
	it.each<[string, GmailDiscountOffer]>([
		['a description over 45 characters', { description: 'x'.repeat(46) }],
		['a lowercase code', { discountCode: 'save20' }],
		['a code under 4 characters', { discountCode: 'A20' }],
		['a code over 20 characters', { discountCode: 'A'.repeat(21) }],
		['an end without an offset', { availabilityEnds: '2028-09-23T18:44:37' }],
		['an end without seconds', { availabilityEnds: '2028-09-23T18:44-07:00' }],
		['an end in month 13', { availabilityEnds: '2028-13-23T18:44:37-07:00' }],
		['only a start', { availabilityStarts: '2028-09-23T18:44:37-07:00' }],
		['only an offer page', { offerPageUrl: 'https://www.example.com/sale' }],
		['nothing', {}],
	])('writes no script for an offer with %s', (_name, discountOffer) => {
		const { objects, warnings } = annotate({ discountOffer });
		expect(objects).toBeUndefined();
		expect(warnings.length).toBeGreaterThan(0);
	});

	it.each<[string, GmailDiscountOffer]>([
		['no description', { discountCode: 'SAVE20', offerPageUrl: 'https://www.example.com/sale' }],
		['no page', { discountCode: 'SAVE20', freeShippingDescription: 'Free shipping' }],
	])('keeps the deal annotation of a deal card with %s', (_name, discountOffer) => {
		const { objects, warnings } = annotate({ discountOffer });
		expect(objects).toEqual([
			{ '@context': 'http://schema.org/', '@type': 'DiscountOffer', discountCode: 'SAVE20' },
		]);
		expect(warnings.length).toBeGreaterThan(0);
	});

	it('leaves out an unsafe page', () => {
		const { objects, warnings } = annotate({
			discountOffer: { description: '20% off', offerPageUrl: 'javascript:alert(1)' },
		});
		expect(objects).toEqual([
			{ '@context': 'http://schema.org/', '@type': 'DiscountOffer', description: '20% off' },
		]);
		expect(warnings).toHaveLength(1);
	});

	it.each<[string, Partial<GmailPromotionCard>]>([
		['an http image', { image: 'http://www.example.com/1.png' }],
		['a WebP image', { image: 'https://www.example.com/1.webp?w=600' }],
		['no image', { image: '' }],
		['an unsafe link', { url: 'javascript:alert(1)' }],
		['no link', { url: '' }],
	])('drops a card with %s', (_name, extra) => {
		const { objects, warnings } = annotate({ promotionCards: [card(1, extra)] });
		expect(objects).toBeUndefined();
		expect(warnings.length).toBeGreaterThan(0);
	});

	it.each<[string, Partial<GmailPromotionCard>]>([
		['no currency', { price: 10 }],
		['no price', { priceCurrency: 'USD', discountValue: 5 }],
		['a currency symbol', { price: 10, priceCurrency: '$' }],
		['a price of zero', { price: 0, priceCurrency: 'USD' }],
		['a price that is not a number', { price: Number.NaN, priceCurrency: 'USD' }],
	])('leaves the price out with %s', (_name, extra) => {
		const { objects, warnings } = annotate({ promotionCards: [card(1, extra)] });
		expect(objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/1.png',
				url: 'https://www.example.com/deals/1',
			},
		]);
		expect(warnings.length).toBeGreaterThan(0);
	});

	it.each([0, -5, 10.01])('leaves out a discount of %s on a price of 10', (discountValue) => {
		const { objects, warnings } = annotate({
			promotionCards: [card(1, { price: 10, priceCurrency: 'EUR', discountValue })],
		});
		expect(objects[0]).toMatchObject({ price: 10, priceCurrency: 'EUR' });
		expect(objects[0]).not.toHaveProperty('discountValue');
		expect(warnings).toHaveLength(1);
	});

	it('keeps ten cards and numbers them', () => {
		const { objects, warnings } = annotate({
			promotionCards: Array.from({ length: 11 }, (_, i) => card(i + 1)),
		});
		expect(objects.map((o: { position: number }) => o.position)).toEqual([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
		]);
		expect(warnings).toHaveLength(1);
	});

	it('drops a card that repeats an image', () => {
		const { objects, warnings } = annotate({
			promotionCards: [card(1), card(2, { image: card(1).image }), card(3)],
		});
		expect(objects.map((o: { url: string }) => o.url)).toEqual([
			'https://www.example.com/deals/1',
			'https://www.example.com/deals/3',
		]);
		expect(warnings).toHaveLength(1);
	});

	it('shows headlines and prices on every card of a carousel or on none', () => {
		const { objects, warnings } = annotate({
			promotionCards: [
				card(1, { headline: 'One', price: 10, priceCurrency: 'USD', discountValue: 2 }),
				card(2),
			],
		});
		expect(objects).toEqual([
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/1.png',
				url: 'https://www.example.com/deals/1',
				position: 1,
			},
			{
				'@context': 'http://schema.org/',
				'@type': 'PromotionCard',
				image: 'https://www.example.com/2.png',
				url: 'https://www.example.com/deals/2',
				position: 2,
			},
		]);
		expect(warnings).toHaveLength(2);
	});

	it('names the card a warning is about when there are several', () => {
		const broken = card(2, { price: -1, priceCurrency: 'USD' });
		expect(annotate({ promotionCards: [card(1), broken] }).warnings).toEqual([
			'Gmail annotation: promotion card 2: price left out, it must be a positive number.',
			'Gmail annotation: promotion card 2: price left out, it needs both price and priceCurrency.',
		]);
		expect(annotate({ promotionCards: [broken] }).warnings).toEqual([
			'Gmail annotation: price left out, it must be a positive number.',
			'Gmail annotation: price left out, it needs both price and priceCurrency.',
		]);
		// Numbered as the caller lists them, also after a card that was left out.
		expect(
			annotate({
				promotionCards: [
					card(1, { url: '' }),
					card(2, { headline: 'Two' }),
					card(3),
					card(4, { image: card(2).image, headline: 'Four' }),
				],
			}).warnings
		).toEqual([
			'Gmail annotation: promotion card 1: card left out, it needs an image and a url.',
			'Gmail annotation: promotion card 4: card left out, its image is on another card.',
			'Gmail annotation: headline left out, every card of a carousel needs one. Missing on promotion card 3.',
		]);
	});

	it('writes no script when nothing is set', () => {
		expect(annotate({}).objects).toBeUndefined();
		expect(annotate({ promotionCards: [] }).objects).toBeUndefined();
	});
});

describe('JSON-LD annotation script embedding', () => {
	const breakout = '</script><img src=x onerror=alert(1)>';
	const url = `https://www.example.com/?q=${breakout}`;

	// The code, the dates and the currency are checked against patterns that hold
	// no `<`, so those reject the payload; every other field has to escape it.
	it.each<[string, GmailAnnotations]>([
		['logo', { logo: url }],
		['description', { discountOffer: { description: breakout } }],
		[
			'freeShippingDescription',
			{
				discountOffer: {
					description: '20% off',
					offerPageUrl: 'https://www.example.com',
					freeShippingDescription: breakout,
				},
			},
		],
		['offerPageUrl', { discountOffer: { description: '20% off', offerPageUrl: url } }],
		[
			'merchantHomepageUrl',
			{ discountOffer: { description: '20% off', merchantHomepageUrl: url } },
		],
		['image', { promotionCards: [card(1, { image: url })] }],
		['url', { promotionCards: [card(1, { url })] }],
		['headline', { promotionCards: [card(1, { headline: breakout })] }],
	])('does not allow a </script> breakout from %s', (field, gmailAnnotations) => {
		const { html, objects } = annotate(gmailAnnotations);
		expect(html).not.toContain('</script><img');
		expect(html).not.toContain('<img src=x onerror=alert(1)>');
		expect(html).toContain('\\u003c/script>');
		// The JSON still parses, and to the value that went in.
		expect(objects).toHaveLength(1);
		expect(objects[0][field]).toContain(breakout);
	});

	it.each<[string, GmailAnnotations]>([
		['discountCode', { discountOffer: { description: '20% off', discountCode: breakout } }],
		[
			'availabilityStarts',
			{ discountOffer: { description: '20% off', availabilityStarts: breakout } },
		],
		['availabilityEnds', { discountOffer: { description: '20% off', availabilityEnds: breakout } }],
		['priceCurrency', { promotionCards: [card(1, { price: 1, priceCurrency: breakout })] }],
	])('leaves out a </script> value of %s', (field, gmailAnnotations) => {
		const { html, objects } = annotate(gmailAnnotations);
		expect(html).not.toContain('onerror');
		expect(objects).toHaveLength(1);
		expect(objects[0]).not.toHaveProperty(field);
	});
});

describe('escapeJsonValue hardening', () => {
	it('escapes < and control chars so the result parses inside a JSON string', () => {
		const raw = 'a</script>b\u0001c\u2028d';
		const escaped = escapeJsonValue(raw);
		expect(escaped).not.toContain('<');
		// Round-trips through JSON.parse as part of a JSON string literal.
		expect(JSON.parse(`"${escaped}"`)).toBe(raw);
	});

	it('escapes every C0 control code unit with its short or \\u form', () => {
		const short: Record<number, string> = {
			0x08: '\\b',
			0x09: '\\t',
			0x0a: '\\n',
			0x0c: '\\f',
			0x0d: '\\r',
		};
		for (let code = 0; code < 0x20; code++) {
			const ch = String.fromCharCode(code);
			const expected = short[code] ?? `\\u${code.toString(16).padStart(4, '0')}`;
			expect(escapeJsonValue(`a${ch}b`), `U+${code.toString(16)}`).toBe(`a${expected}b`);
			expect(JSON.parse(`"${escapeJsonValue(ch)}"`)).toBe(ch);
		}
	});

	it('escapes the JSON delimiters, <, U+2028 and U+2029 and nothing else', () => {
		expect(escapeJsonValue('"\\<>\u2028\u2029')).toBe('\\"\\\\\\u003c>\\u2028\\u2029');
		expect(escapeJsonValue("plain 'text' & > é")).toBe("plain 'text' & > é");
	});

	it('keeps surrogate pairs and lone surrogates untouched', () => {
		const value = 'mail \u{1F4E7}\uD800 end';
		expect(escapeJsonValue(value)).toBe(value);
		expect(JSON.parse(`"${escapeJsonValue(`${value}\n<`)}"`)).toBe(`${value}\n<`);
	});
});

describe('repeat-block re-parse resilience', () => {
	const makeBlocks = (): EditorBlock[] => [
		{
			id: 'item',
			type: 'text',
			content: {
				html: '<p>{{product.name}}</p>',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
				repeat: {
					variable: 'products',
					itemAlias: 'product',
				},
			},
		} as unknown as EditorBlock,
	];

	it('does not throw when a per-item value contains a raw control char', () => {
		const products = JSON.stringify([
			{ name: 'Widget A' },
			{ name: 'Bad\u0001Value' },
			{ name: 'Widget C' },
		]);

		let html = '';
		expect(() => {
			html = renderEmailHtml(makeBlocks(), { variableValues: { products } });
		}).not.toThrow();

		// Benign items still render.
		expect(html).toContain('Widget A');
		expect(html).toContain('Widget C');
	});
});
