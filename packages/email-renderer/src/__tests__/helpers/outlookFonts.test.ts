import { describe, expect, it } from 'vitest';
import { BRAND_FONTS } from '@owlat/shared/brandKit';
import type { EditorBlock } from '@owlat/shared';
import { renderPlainMail } from '../../plainMail';
import { renderEmailHtml } from '../../renderer';
import { renderSendSection } from '../../sendSection';
import { simulateEmailClient } from '../../simulators/simulate';
import type { RenderOptions } from '../../types';

/** The font Outlook on Windows shows for a web font, and where the email can name one. */

const text = (content: object = {}) => ({
	id: 't',
	type: 'text',
	content: { html: 'Hello', blockType: 'paragraph', ...content },
});
const button = (content: object = {}) => ({
	id: 'b',
	type: 'button',
	content: {
		text: 'Shop',
		url: 'https://example.com',
		backgroundColor: '#1e3a5f',
		textColor: '#ffffff',
		align: 'center',
		paddingX: 24,
		paddingY: 12,
		...content,
	},
});
const menu = (content: object = {}) => ({
	id: 'm',
	type: 'menu',
	content: { items: [{ label: 'Home', url: 'https://example.com' }], align: 'center', ...content },
});

const render = (blocks: unknown[], options?: RenderOptions) =>
	renderEmailHtml(blocks as EditorBlock[], options);

/** The substitutes in the head, as `web font: substitute (family)`. */
const substitutes = (html: string): string[] =>
	[
		...html.matchAll(
			/@font-face\{font-family:"([^"]*)";mso-generic-font-family:(\w+);mso-font-alt:"([^"]*)"\}/g
		),
	].map(([, font, family, substitute]) => `${font}: ${substitute} (${family})`);

/** The first font of the stack Word shows the element around `label` in. */
const outlookFontOf = (html: string, label: string): string | undefined => {
	const shown = simulateEmailClient(html, 'outlookDesktop').html;
	const before = shown.slice(0, shown.indexOf(`>${label}<`));
	return [...before.matchAll(/font-family:([^;"]*)/g)].at(-1)?.[1]?.split(',')[0];
};

const LORA = "'Lora', Georgia, serif";

describe('the font Outlook on Windows shows', () => {
	it.each(BRAND_FONTS.filter((font) => font.webFontUrl))(
		'is the fallback named after $id',
		({ stack }) => {
			const fallback = stack.split(',')[1]!.trim();
			const html = render([text()], { theme: { fontFamily: stack } });
			expect(outlookFontOf(html, 'Hello')).toBe(fallback);
		}
	);

	it.each<[string, unknown, RenderOptions?]>([
		['the theme', text(), { theme: { fontFamily: LORA } }],
		['a text block', text({ fontFamily: LORA })],
		['a heading', text({ blockType: 'h1', fontFamily: LORA })],
		['the heading font', text({ blockType: 'h2' }), { theme: { headingFontFamily: LORA } }],
		[
			'the heading font of a heading inside a text block',
			text({ html: '<h2>Hello</h2>' }),
			{ theme: { headingFontFamily: LORA } },
		],
		[
			'an inline span',
			text({ html: `<span style="font-family:'Lora',Georgia,serif">Hello</span>` }),
		],
		[
			'an inline span with encoded quotes',
			text({ html: '<span style="font-family:&quot;Lora&quot;, Georgia">Hello</span>' }),
		],
		['a font element', text({ html: '<font face="Lora, Georgia">Hello</font>' })],
		['a button', button({ fontFamily: LORA })],
		['a VML button', button({ fontFamily: LORA, align: 'full', borderRadius: 8 })],
		['a button in the theme font', button(), { theme: { fontFamily: LORA } }],
		['a menu', menu({ fontFamily: LORA })],
		[
			'raw HTML',
			{
				id: 'r',
				type: 'rawHtml',
				content: { html: `<p style="font-family:'Lora',Georgia">Hi</p>` },
			},
		],
		[
			'a column',
			{
				id: 'c',
				type: 'columns',
				content: {
					columnCount: 2,
					ratio: 'equal',
					columns: [[text({ fontFamily: LORA })], [text()]],
				},
			},
		],
		['custom CSS', text(), { customCss: ".brand{font-family:'Lora',Georgia,serif}" }],
	])('is named in the head for %s', (_place, block, options) => {
		expect(substitutes(render([block], options))).toEqual(['Lora: Georgia (roman)']);
	});

	it('is kept apart for a serif heading, a sans-serif body and code', () => {
		const html = render(
			[
				text({ blockType: 'h1', html: 'Title', fontFamily: LORA }),
				text(),
				text({ html: 'npm', fontFamily: "'Fira Code', Consolas, monospace" }),
			],
			{ theme: { fontFamily: "'Open Sans', Arial, sans-serif" } }
		);
		expect(outlookFontOf(html, 'Title')).toBe('Georgia');
		expect(outlookFontOf(html, 'Hello')).toBe('Arial');
		expect(outlookFontOf(html, 'npm')).toBe('Consolas');
	});

	it.each([
		["'Inter', sans-serif", 'Inter: Arial (swiss)'],
		["'Lora', serif", 'Lora: Times New Roman (roman)'],
		["'Fira Code', ui-monospace, Menlo, monospace", 'Fira Code: Courier New (modern)'],
		["'Inter', 'Roboto', 'Helvetica Neue', Verdana", 'Inter: Arial (swiss)'],
		['inter,verdana', 'inter: Verdana (swiss)'],
		["'Dr. Sugiyama', cursive", 'Dr. Sugiyama: Comic Sans MS (script)'],
	])('comes from the first font of %s that Windows has', (fontFamily, expected) => {
		expect(substitutes(render([text({ fontFamily })]))).toEqual([expected]);
	});

	it('is the first substitute when two stacks disagree', () => {
		const html = render([
			text({ fontFamily: "'Inter', Verdana" }),
			text({ fontFamily: "'inter', Georgia" }),
		]);
		expect(substitutes(html)).toEqual(['Inter: Verdana (swiss)']);
	});

	it('is the same where the web font stands alone', () => {
		const html = render([
			text({ fontFamily: "'Inter', Arial" }),
			text({ html: 'Alone', fontFamily: 'Inter' }),
		]);
		expect(outlookFontOf(html, 'Alone')).toBe('Arial');
	});

	it('is Times New Roman for a web font without a rule', () => {
		const html = render([text({ fontFamily: "'Inter', Arial" })]).replace(
			/@font-face\{[^}]*\}/,
			''
		);
		expect(outlookFontOf(html, 'Hello')).toBe('Times New Roman');
	});
});

describe('the Outlook font rules', () => {
	const inter = { theme: { fontFamily: "'Inter', Arial, sans-serif" } };

	it.each(BRAND_FONTS.filter((font) => !font.webFontUrl))(
		'are left out for the system font $id',
		({ stack }) => {
			const html = render([text({ fontFamily: stack })], { theme: { fontFamily: stack } });
			expect(html).not.toContain('@font-face');
		}
	);

	it.each([
		"'Inter'",
		"'Inter</style><script>', Arial",
		`'Inter"}*{color:red', Arial`,
		"'Inter--><img>', Arial",
		'{{font}}, Arial',
		'inherit',
		'',
	])('are left out for %s', (fontFamily) => {
		expect(render([text({ fontFamily })])).not.toContain('@font-face');
	});

	it('are for Outlook on Windows alone', () => {
		const html = render([text()], inter);
		expect(html).toMatch(/<!--\[if mso\]><style>@font-face\{[^<]*\}<\/style><!\[endif\]-->/);
		for (const client of ['outlookNew', 'gmail', 'appleMail'] as const) {
			const visible = simulateEmailClient(html, client).html.replace(/<!--[\s\S]*?-->/g, '');
			expect(visible).not.toContain('@font-face');
			expect(visible).toContain('font-family:&#39;Inter&#39;, Arial, sans-serif');
		}
	});

	it('survive minifying', () => {
		expect(substitutes(render([text()], { ...inter, minify: true }))).toEqual([
			'Inter: Arial (swiss)',
		]);
	});

	it('cover the sections a send adds, which use the theme font', () => {
		const section = renderSendSection(
			{ width: 600, fontFamily: inter.theme.fontFamily, backgroundColor: '#ffffff' },
			{ fontSize: 12, padding: '8px' },
			() => 'Unsubscribe'
		);
		const html = render([text()], inter).replace('</body>', `${section}</body>`);
		expect(outlookFontOf(html, 'Unsubscribe')).toBe('Arial');
	});

	it('are in a plain mail in a web font, and in no other', () => {
		expect(substitutes(renderPlainMail('<p>Hi</p>', inter))).toEqual(['Inter: Arial (swiss)']);
		expect(renderPlainMail('<p>Hi</p>', {})).not.toContain('<!--[if mso]>');
	});
});

describe('web font files', () => {
	const NOT_OUTLOOK = /<!--\[if !mso\]><!-->([\s\S]*?)<!--<!\[endif\]-->/g;
	const hidden = (html: string) =>
		[...html.matchAll(NOT_OUTLOOK)].map((match) => match[1]).join('');

	it('are linked for every client but Outlook on Windows', () => {
		const html = render([text()], { fontUrls: ['https://fonts.example.com/css'] });
		expect(hidden(html)).toContain('<link href="https://fonts.example.com/css"');
		expect(html.replace(NOT_OUTLOOK, '')).not.toContain('<link');
	});

	it('of custom CSS are hidden from Outlook on Windows, and its other rules are not', () => {
		const face = "@font-face{font-family:'Brand';src:url(https://example.com/b.woff2)}";
		const html = render([text({ fontFamily: "'Brand', Georgia" })], {
			customCss: `.a{color:red}\n${face}\n.b{color:blue}`,
		});
		expect(hidden(html)).toContain(face);
		const rest = html.replace(NOT_OUTLOOK, '');
		expect(rest).not.toContain('b.woff2');
		expect(rest).toMatch(/\.a\{color:red\}\s*\.b\{color:blue\}/);
		expect(substitutes(html)).toEqual(['Brand: Georgia (roman)']);
	});

	it('of custom CSS leave a gap, so the text around them cannot close the element', () => {
		const html = render([text()], {
			customCss: '.a{color:red}<@font-face{}/style>',
		});
		expect(html).toContain('< /style>');
	});
});
