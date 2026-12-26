import { describe, expect, it } from 'vitest';
import { GMAIL_CSS_LIMIT_CHARS } from '@owlat/shared/emailLimits';
import type { EditorBlock } from '@owlat/shared';
import { renderEmailHtml } from '../renderer';
import type { RenderOptions, TargetClient } from '../types';

/** What each client is left with of an email the renderer produced. */

const text = {
	id: 't',
	type: 'text',
	content: { html: 'Hello', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
};
const button = (content: object = {}) => ({
	id: 'b',
	type: 'button',
	content: {
		text: 'Shop',
		url: 'https://example.com',
		backgroundColor: '#1e3a5f',
		textColor: '#ffffff',
		align: 'center',
		borderRadius: 8,
		paddingX: 24,
		paddingY: 12,
		...content,
	},
});
const accordion = {
	id: 'a',
	type: 'accordion',
	content: { sections: [{ id: 's', title: 'Shipping', items: [text] }] },
};

const render = (targetClient: TargetClient, blocks: unknown[], options: RenderOptions = {}) =>
	renderEmailHtml(blocks as EditorBlock[], { ...options, targetClient });

const styles = (html: string): string =>
	[...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');

describe('Gmail', () => {
	it('keeps the base rules and classes, so the mobile layout applies', () => {
		const html = render('gmail', [text]);
		expect(styles(html)).toContain('@media only screen and (max-width:480px)');
		expect(styles(html)).toContain('.owlat-col{');
		expect(html).toContain('class="owlat-wrap"');
	});

	it('loses dark mode, animations and toggles', () => {
		const css = styles(render('gmail', [accordion]));
		expect(css).not.toContain('prefers-color-scheme');
		expect(css).not.toContain('@keyframes');
		expect(css).not.toContain(':checked');
	});

	it('follows custom CSS it can parse', () => {
		const css = styles(render('gmail', [text], { customCss: '.a{color:red}' }));
		expect(css).toContain('.a{color:red}');
	});

	it.each([
		['a selector it cannot parse', '.a{color:red}.b:is(p,a){color:red}'],
		['a colour written with spaces', '.a{color:red}.b{color:rgb(1 2 3)}'],
		['a missing brace', '.a{color:red}.b{color:red'],
		['an unclosed string', '.a{color:red}.b{font-family:"Arial}'],
	])('discards all custom CSS for %s', (_name, customCss) => {
		const css = styles(render('gmail', [text], { customCss }));
		expect(css).not.toContain('.a{');
		expect(css).toContain('.owlat-col{');
	});

	it('discards the custom CSS that crosses the limit over all style elements', () => {
		const filler = '.f{color:red}'.repeat(Math.ceil(GMAIL_CSS_LIMIT_CHARS / 13));
		const css = styles(render('gmail', [text], { customCss: `.a{color:red}${filler}` }));
		expect(css).not.toContain('.a{');
		expect(css).toContain('.owlat-col{');
	});

	it('removes single selectors, queries and properties it does not follow', () => {
		const customCss = [
			'.a,.b[href],.c:first-child,.d:hover,[class~="e"]{color:red;position:absolute;--x:1}',
			'@media (prefers-color-scheme:dark){.f{color:red}}',
			'@media print{.g{color:red}}',
			'@import url(https://example.com/x.css);',
			'@supports (color:red){.h{color:red}}',
		].join('\n');
		const css = styles(render('gmail', [text], { customCss }));
		expect(css).toContain('.a,.d:hover,[class~="e"]{color:red}');
		expect(css).not.toMatch(/\.[bcfgh]\b[^{}]*\{color:red/);
		expect(css).not.toContain('example.com');
	});

	it('drops every style element in the app with another provider’s account', () => {
		const html = render('gmailOtherAccount', [text, button()]);
		expect(html).not.toContain('<style');
		expect(html).toContain('border-radius:8px');
	});
});

describe('Outlook on Windows', () => {
	it('shows what the conditional comments give Word, and only that', () => {
		const html = render('outlookDesktop', [text]);
		expect(html).not.toContain('<!--[if');
		expect(html).toContain('<table width="600"');
	});

	it('draws a button of a known width as its rounded shape', () => {
		const html = render('outlookDesktop', [button({ align: 'full' })]);
		expect(html).not.toContain('<v:');
		expect(html).toMatch(/<td style="[^"]*border-radius:8px;[^"]*background:#1e3a5f;"/);
	});

	it('draws other buttons with square corners', () => {
		expect(render('outlookDesktop', [button()])).not.toContain('border-radius');
	});

	it('follows no media query, and max-width only on a table', () => {
		const html = render('outlookDesktop', [
			{
				id: 'i',
				type: 'image',
				content: { src: 'https://example.com/a.png', alt: 'a', width: 50 },
			},
		]);
		expect(styles(html)).not.toContain('@media');
		expect(html).not.toMatch(/<(?!table\b)\w+[^>]*style="[^"]*max-width/);
	});

	it('keeps display:none, so hidden text stays hidden', () => {
		const html = render('outlookDesktop', [text], { preheaderText: 'Preview line' });
		expect(html).toMatch(/style="[^"]*display:none[^"]*"[^>]*>Preview line/);
	});
});

describe('the other clients', () => {
	it('Apple Mail shows the email as sent', () => {
		expect(render('appleMail', [text, button(), accordion])).toBe(
			renderEmailHtml([text, button(), accordion] as unknown as EditorBlock[])
		);
	});

	it.each<[TargetClient, boolean]>([
		['outlookNew', true],
		['samsungMail', true],
		['fastmail', true],
		['yahooMail', false],
		['thunderbird', false],
		['protonMail', false],
		['hey', false],
	])('%s follows the dark rules: %s', (client, follows) => {
		expect(styles(render(client, [text])).includes('prefers-color-scheme:dark')).toBe(follows);
	});

	it('only Apple Mail loads linked web fonts', () => {
		const fontUrls = ['https://fonts.example.com/css'];
		expect(render('appleMail', [text], { fontUrls })).toContain('<link');
		for (const client of ['gmail', 'outlookNew', 'samsungMail', 'yahooMail'] as const) {
			expect(render(client, [text], { fontUrls })).not.toContain('<link');
		}
	});

	it('Yahoo keeps the mobile layout and Thunderbird does not', () => {
		expect(styles(render('yahooMail', [text]))).toContain('(max-width:480px)');
		expect(styles(render('thunderbird', [text]))).not.toContain('@media');
	});

	it('new Outlook drops gradients and transforms, and follows media queries', () => {
		const html = render('outlookNew', [text], {
			customCss: '.a{background:linear-gradient(red,blue);transform:none;color:red}',
		});
		expect(styles(html)).toContain('.a{color:red}');
		expect(styles(html)).toContain('(max-width:480px)');
	});
});

describe('clients that drop CSS gradients', () => {
	const NAVY_TO_SKY = {
		direction: 'to right',
		stops: [
			{ color: '#bae6fd', position: 0 },
			{ color: '#1e3a8a', position: 100 },
		],
	};
	const white = { ...text, content: { ...text.content, textColor: '#ffffff' } };
	const onGradient = (type: string, content: object = {}) => ({
		id: 'g',
		type,
		content: { backgroundGradient: NAVY_TO_SKY, ...content },
	});
	const DROPPING: TargetClient[] = ['yahooMail', 'outlookDesktop', 'outlookNew'];

	/** The background colour under `label`: the innermost open element that has one. */
	const colorUnder = (html: string, label: string): string | undefined => {
		const open: { tag: string; color?: string }[] = [];
		const before = html.slice(html.indexOf('<body'), html.lastIndexOf(label));
		for (const [, close, tag, attributes] of before.matchAll(/<(\/?)(\w+)([^>]*)>/g)) {
			if (/^(?:img|br|hr|meta|input)$/.test(tag!)) continue;
			if (close) open.splice(open.map((element) => element.tag).lastIndexOf(tag!));
			else {
				const color = /[;"]\s*background(?:-color)?:\s*(#[\da-f]+)/i.exec(attributes!)?.[1];
				open.push({ tag: tag!, color });
			}
		}
		return open.findLast((element) => element.color)?.color;
	};

	const image = 'https://example.com/a.jpg';
	const cases: Record<string, [label: string, block: object]> = {
		section: ['Hello', onGradient('text', white.content)],
		columns: [
			'Hello',
			onGradient('columns', { columnCount: 1, ratio: 'equal', columns: [[white]] }),
		],
		container: ['Hello', onGradient('container', { items: [white] })],
		'container with an image': [
			'Hello',
			onGradient('container', { items: [white], backgroundImage: image }),
		],
		'nested container': [
			'Hello',
			{
				id: 'c',
				type: 'container',
				content: { items: [onGradient('container', { items: [white] })] },
			},
		],
		'nested container with an image': [
			'Hello',
			{
				id: 'c',
				type: 'container',
				content: { items: [onGradient('container', { items: [white], backgroundImage: image })] },
			},
		],
		hero: ['Hello', onGradient('hero', { items: [white] })],
		'hero with an image': ['Hello', onGradient('hero', { items: [white], backgroundImage: image })],
		'full-width section': ['Hello', onGradient('text', { ...white.content, fullWidth: true })],
		'full-width container with an image': [
			'Hello',
			onGradient('container', { items: [white], fullWidth: true, backgroundImage: image }),
		],
		'full-width hero': ['Hello', onGradient('hero', { items: [white], fullWidth: true })],
		button: ['Shop', button({ backgroundColor: '', backgroundGradient: NAVY_TO_SKY })],
	};

	describe.each(Object.entries(cases))('%s', (_name, [label, block]) => {
		it.each(DROPPING)('stands on a solid colour in %s', (client) => {
			const html = render(client, [block]);
			expect(html).not.toContain('linear-gradient');
			expect(colorUnder(html, label)).toBe('#1e3a8a');
		});

		it('paints the gradient over the colour elsewhere', () => {
			const html = render('appleMail', [block]);
			for (const [style] of html.matchAll(/style="[^"]*linear-gradient[^"]*"/g)) {
				expect(style).not.toMatch(/background:.*background-color:/);
			}
			expect(html).toContain('linear-gradient(to right, #bae6fd 0%, #1e3a8a 100%)');
		});
	});
});
