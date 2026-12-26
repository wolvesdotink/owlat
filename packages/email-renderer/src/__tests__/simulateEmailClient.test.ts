import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderEmailHtml } from '../renderer';
import { clientProfiles } from '../simulators/profiles';
import { simulateEmailClient } from '../simulators/simulate';
import type { TargetClient } from '../types';

const blocks = [
	{
		id: 't',
		type: 'text',
		content: { html: 'Hello', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
	},
] as EditorBlock[];

describe('simulateEmailClient — what it reports', () => {
	it.each(
		Object.keys(clientProfiles).filter(
			(client) => clientProfiles[client as TargetClient].styles !== 'none'
		)
	)('%s: reports no dropped styles for an email without custom CSS', (client) => {
		const result = simulateEmailClient(renderEmailHtml(blocks), client as TargetClient);
		expect(result.droppedStyles).toEqual([]);
	});

	it('says why Gmail dropped the custom CSS', () => {
		const dropped = (customCss: string) =>
			simulateEmailClient(renderEmailHtml(blocks, { customCss }), 'gmail').droppedStyles;
		expect(dropped('.a{color:red}')).toEqual([]);
		expect(dropped('.a{color:red')).toEqual(['syntax']);
		expect(dropped(`.a{color:red}/*${'x'.repeat(17_000)}*/`)).toEqual(['limit']);
	});

	it('says that the Gmail app reads no styles for another provider’s account', () => {
		const result = simulateEmailClient(renderEmailHtml(blocks), 'gmailOtherAccount');
		expect(result.droppedStyles).toEqual(['none']);
	});

	it('counts declarations, elements and images', () => {
		const html =
			'<html><body><p style="color:red;position:absolute;-webkit-hyphens:none">x</p>' +
			'<picture><source srcset="b.png"><img src="data:image/png;base64,AA" srcset="c.png 2x"></picture></body></html>';
		expect(simulateEmailClient(html, 'gmail')).toEqual({
			html: '<html><body><p style="color:red">x</p><img></body></html>',
			removedCssDeclarations: 1,
			removedElements: 2,
			strippedAttributes: 1,
			blockedImages: 1,
			droppedStyles: [],
		});
	});

	it('blocks remote images only in Thunderbird, and keeps their alt text', () => {
		const html = '<img alt="Logo" src="https://example.com/a.png">';
		expect(simulateEmailClient(html, 'thunderbird').html).toBe('<img alt="Logo">');
		expect(simulateEmailClient(html, 'yahooMail').html).toBe(html);
		expect(simulateEmailClient(html, 'protonMail').html).toBe(html);
	});

	it('pads a cell in Outlook on Windows by mso-padding-alt, whatever the order', () => {
		const shown = (html: string) => simulateEmailClient(html, 'outlookDesktop').html;
		expect(shown('<td style="mso-padding-alt:12px 16px;padding:0">x</td>')).toMatch(
			/;padding:12px 16px">/
		);
		expect(shown('<td style="padding:0!important;mso-padding-alt:12px">x</td>')).toContain(
			'style="mso-padding-alt:12px;padding:12px"'
		);
		// Word pads cells only, and other clients don't know the property.
		expect(shown('<a style="mso-padding-alt:12px">x</a>')).not.toContain(';padding');
		const cell = '<td style="padding:0;mso-padding-alt:12px 16px">x</td>';
		expect(simulateEmailClient(cell, 'appleMail').html).toBe(cell);
	});

	it('draws no VML colour Outlook does not read', () => {
		const box = (attributes: string, fill = '') =>
			simulateEmailClient(
				`<!--[if mso]><v:rect style="width:90px;height:30px" ${attributes}>${fill}</v:rect><![endif]-->`,
				'outlookDesktop'
			).html;
		expect(box('fillcolor="#c63d2f"')).toContain('background:#c63d2f');
		// Office writes a palette index behind a colour.
		expect(box('fillcolor="#c63d2f [3204]"')).toContain('background:#c63d2f;');
		expect(box('', '<v:fill src="https://example.com/a.png" color="none" />')).toContain(
			"background:transparent url('https://example.com/a.png')"
		);
		expect(box('fillcolor="rgba(198,61,47,0.5)"')).not.toContain('background:');
		expect(box('fillcolor="#c63d2f" strokeweight="2px" strokecolor="rgba(0,0,0,0.5)"')).toContain(
			'border:2px solid transparent'
		);
		expect(
			box('', '<v:fill type="gradient" color="#c63d2f" color2="rgba(0,0,0,0)" angle="0" />')
		).toContain('background:#c63d2f;');
	});

	it('drops what Orange drops for how it is written', () => {
		const shown = (css: string) =>
			simulateEmailClient(`<head><style>${css}</style></head>`, 'orange').html;
		expect(shown('.a{display:flex !important;color:red !important}')).toContain(
			'.a{color:red !important}'
		);
		expect(shown('.a{color:red!important;margin:0}')).toContain('.a{margin:0}');
		// A comment costs the whole rule, or the whole attribute.
		expect(shown('.a{/* x */color:red}.b{margin:0}')).toContain('<style>.b{margin:0}</style>');
		expect(
			simulateEmailClient('<style>.a{color:red;/* dark: red */}</style>', 'orange')
				.removedCssDeclarations
		).toBe(1);
		expect(simulateEmailClient('<p style="/* x */color:red">x</p>', 'orange').html).toBe(
			'<p>x</p>'
		);
	});

	it('leaves quoted markup characters and entities in attributes alone', () => {
		const html = `<p title="a > b" style="font-family:&quot;Open Sans&quot;,Arial;position:fixed">x</p>`;
		expect(simulateEmailClient(html, 'gmail').html).toBe(
			'<p title="a > b" style="font-family:&quot;Open Sans&quot;,Arial">x</p>'
		);
	});
});

describe('simulateEmailClient — colour scheme', () => {
	const html = renderEmailHtml(blocks);

	it('pins the dark rules a client follows', () => {
		expect(simulateEmailClient(html, 'appleMail', { colorScheme: 'dark' }).html).toContain(
			'@media (min-width:0){'
		);
		expect(simulateEmailClient(html, 'gmail', { colorScheme: 'dark' }).html).toBe(
			simulateEmailClient(html, 'gmail', { colorScheme: 'light' }).html
		);
	});

	it('marks a dark email the way Outlook.com does', () => {
		expect(simulateEmailClient(html, 'outlookNew', { colorScheme: 'dark' }).html).toContain(
			'<html data-ogsc data-ogsb'
		);
		expect(simulateEmailClient(html, 'outlookNew', { colorScheme: 'light' }).html).not.toContain(
			'<html data-ogsc'
		);
	});

	it('shows the dark link colour in Outlook.com, which drops :not()', () => {
		const shown = simulateEmailClient(html, 'outlookNew', { colorScheme: 'dark' }).html;
		expect(shown).not.toContain(':not(');
		expect(shown).toContain('[data-ogsc] .owlat-link{color:#93c5fd!important}');
	});

	const TEXT_TAGS = ['p', 'span', 'div', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

	it.each<[TargetClient, string]>([
		['outlookNew', '[data-ogsc] '],
		['fastmail', ''],
	])('%s shows a block’s own dark colours without CSS variables', (client, scope) => {
		const [block] = blocks as [EditorBlock];
		const own = { darkBackgroundColor: '#1E1E1E', darkTextColor: '#FFE98A' };
		const email = renderEmailHtml([
			{ ...block, content: { ...block.content, ...own } } as EditorBlock,
		]);
		const shown = simulateEmailClient(email, client, { colorScheme: 'dark' }).html;
		expect(shown).not.toContain('var(');

		const classes = / class="(owlat-dark-bg [^"]*)"/.exec(shown)![1]!.split(' ');
		/** The selectors on the block's own classes that set `declaration`. */
		const setting = (declaration: string): string =>
			[...shown.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
				.filter(([, , declarations]) => declarations === `${declaration}!important`)
				.map(([, selectors]) => selectors!.trim())
				.filter((selectors) => classes.some((name) => selectors.startsWith(`${scope}.${name}`)))
				.join(',');
		expect(setting('background-color:#1e1e1e')).not.toBe('');
		const text = setting('color:#ffe98a');
		for (const tag of TEXT_TAGS) expect(text).toMatch(new RegExp(`[ (,]${tag}[,)]|[ ]${tag}$`));
	});
});
