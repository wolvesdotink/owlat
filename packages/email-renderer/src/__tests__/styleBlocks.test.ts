import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { GMAIL_CSS_LIMIT_CHARS } from '@owlat/shared/emailLimits';
import { registerBlock, unregisterBlock } from '../blocks';
import { blockFixtures } from '../preview/fixtures';
import { renderEmailHtml } from '../renderer';
import { sanitizeCss } from '../sanitize';
import type { RenderContext, RenderOptions } from '../types';

/** The contents of the `<style>` elements in `<head>`, the only ones Gmail reads. */
const headStyles = (blocks: EditorBlock[], options?: RenderOptions): string[] => {
	const html = renderEmailHtml(blocks, options);
	const head = html.slice(0, html.indexOf('</head>'));
	return [...head.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]!);
};

const text: EditorBlock = {
	id: 'text',
	type: 'text',
	content: { html: '<p>Hello</p>', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
};
const everyBlock: EditorBlock[] = [
	...Object.values(blockFixtures).flat(),
	...blockFixtures.table.map(
		(table) =>
			({
				...table,
				id: 'stacked',
				content: { ...table.content, responsiveMode: 'stack' },
			}) as EditorBlock
	),
	{ ...text, id: 'mobile', content: { ...text.content, mobileFontSize: 20 } } as EditorBlock,
	{ ...text, id: 'hidden', content: { ...text.content, hideOnMobile: true } } as EditorBlock,
];

/**
 * What makes Gmail discard a whole `<style>` element
 * (https://developers.google.com/workspace/gmail/design/css), plus the at-rules
 * that page does not say it can parse. Written apart from the renderer's own
 * check, so the two cannot be wrong together.
 */
const gmailProblems = (css: string): string[] => {
	const problems: string[] = [];
	const report = (label: string, pattern: RegExp) => {
		for (const match of css.matchAll(pattern)) problems.push(`${label}: ${match[0]}`);
	};
	report('functional selector', /:(?:is|where|has|matches|-webkit-any)\(/g);
	report('complex :not()', /:not\((?:[^()]*[\s,][^()]*\)|[^()]*\()/g);
	report('attribute selector flag', /\[[^\]]*["']\s*[is]\s*\]/gi);
	report('range media query', /@media[^{]*[<>=][^{]*/g);
	report('space-separated colour', /\b(?:rgb|rgba|hsl|hsla)\([^,()]*\)/g);
	report('colour function', /\b(?:hwb|lab|lch|oklab|oklch|color|color-mix)\([^)]*\)/g);
	report('at-rule', /@(?!media\b)[\w-]+/g);

	let depth = 0;
	let atDepth = 0;
	for (const token of css.match(/@media|[{}]/g) ?? []) {
		if (token === '@media') {
			if (depth > 0) problems.push('nested at-rule');
			atDepth++;
		} else depth += token === '{' ? 1 : -1;
		if (depth < 0) problems.push('stray closing brace');
	}
	if (depth !== 0) problems.push('unclosed brace');
	if (atDepth === 0) problems.push('no media query');
	return problems;
};

describe('the style elements of an email', () => {
	it.each<[string, RenderOptions]>([
		['an email', {}],
		['the dark preview', { darkMode: true }],
		['an email with a theme in modern colour syntax', { theme: { linkColor: 'rgb(10 20 30)' } }],
	])('keeps the first element of %s to CSS Gmail parses', (_name, options) => {
		const [base] = headStyles(everyBlock, options);
		expect(gmailProblems(base!)).toEqual([]);
	});

	it('puts the base and responsive rules first and the dark rules second', () => {
		const styles = headStyles(everyBlock);
		expect(styles).toHaveLength(2);
		const [base, dark] = styles as [string, string];
		for (const rule of [
			'table{border-collapse:collapse!important}',
			'a{color:',
			'.owlat-dark-img{display:none}',
			'.owlat-col{display:block!important',
			'.owlat-hide-mobile{display:none!important',
			'.owlat-hide-desktop{display:block!important',
			'{font-size:20px!important}',
			'.owlat-table-stack thead,',
		]) {
			expect(base).toContain(rule);
			expect(dark).not.toContain(rule);
		}
		expect(base).not.toContain('prefers-color-scheme');
		expect(dark).toContain('@media (prefers-color-scheme:dark){');
		expect(dark).toContain('[data-ogsc]');
		expect(dark).toContain('@keyframes');
	});

	it('keeps the toggles of interactive blocks out of the element Gmail needs', () => {
		const [base, second] = headStyles(everyBlock) as [string, string];
		expect(base).not.toContain(':checked');
		expect(second).toContain('.owlat-acc-gate:checked');
		expect(second).toContain('.owlat-car-radio:checked');
	});

	it('gives author CSS the last element, so it wins and cannot break the others', () => {
		const customCss = 'a{color:red}} .broken:is({';
		const styles = headStyles([text], { customCss });
		expect(styles).toEqual([...headStyles([text]), customCss]);
	});

	it('moves collected rules Gmail would reject out of the first element', () => {
		registerBlock('modern', (_content, ctx: RenderContext) => {
			ctx.globalRules.push('.kept{color:rgb(1, 2, 3)}', '.oklch{color:oklch(70% 0.1 200)}');
			ctx.responsiveRules.push('.narrow{width:100%}', '.is-modern:is(td,th){width:100%}');
			return 'modern';
		});
		try {
			const block = { id: 'm', type: 'modern', content: {} } as unknown as EditorBlock;
			const [base, second] = headStyles([block]) as [string, string];
			expect(gmailProblems(base)).toEqual([]);
			expect(base).toContain('.kept{');
			expect(base).toContain('.narrow{');
			expect(second).toContain('.oklch{');
			expect(second).toMatch(
				/@media only screen and \(max-width:480px\)\{\n\.is-modern:is\(td,th\)\{width:100%\}\n\}/
			);
			expect(second.indexOf('.oklch{')).toBeLessThan(second.indexOf('prefers-color-scheme'));
		} finally {
			unregisterBlock('modern');
		}
	});

	it('leaves most of the Gmail limit to blocks and author CSS', () => {
		const size = headStyles([text]).join('').length;
		expect(size).toBeLessThan(GMAIL_CSS_LIMIT_CHARS * 0.4);
	});
});

describe('the dark colours of single blocks', () => {
	const dark = (id: string, colors: Record<string, string>): EditorBlock =>
		({ ...text, id, content: { ...text.content, ...colors } }) as EditorBlock;
	const manyColors = Array.from({ length: 40 }, (_, i) =>
		dark(`b${i}`, { darkTextColor: `#ff00${(i + 16).toString(16)}` })
	);

	it('has one set of rules per colour, however it is written', () => {
		const [, second] = headStyles([
			dark('a', { darkBackgroundColor: 'navy', darkTextColor: '#FFE98A' }),
			dark('b', { darkBackgroundColor: '#000080', darkTextColor: 'rgb(255 233 138)' }),
			dark('c', { darkTextColor: '#fffc' }),
		]) as [string, string];
		expect(second.match(/\{background-color:#000080!important\}/g)).toHaveLength(2);
		expect(second.match(/\{color:#ffe98a!important\}/g)).toHaveLength(2);
		expect(second).toContain('.owlat-dark-text-rgba_255_255_255_0_8_,');
	});

	it.each([
		'{{color}}',
		'canvas',
		'rgb(1,2',
		'red}a{color:red',
		'</style><b>',
		'oklch(70% 0.1 200)',
	])('writes no rules for %s', (value) => {
		const colors = { darkBackgroundColor: value, darkTextColor: value };
		expect(headStyles([dark('a', colors)])).toEqual(headStyles([text]));
	});

	it('never pushes author CSS out of the space Gmail reads', () => {
		const customCss = `.a{color:red}/*${'x'.repeat(6_000)}*/`;
		const styles = headStyles(manyColors, { customCss });
		expect(styles.join('').length).toBeLessThanOrEqual(GMAIL_CSS_LIMIT_CHARS);
		expect(styles.at(-1)).toBe(customCss);
		expect(styles[1]).toContain('{color:#ff0010!important}');
		expect(styles[1]).not.toContain('{color:#ff0037!important}');
	});

	it('leaves author rules their place when only their web fonts are over the limit', () => {
		const rules = `.a{color:red}/*${'x'.repeat(10_000)}*/`;
		const fontFace = `@font-face{font-family:A;src:url(https://example.com/${'a'.repeat(1_500)}.woff2)}`;
		const styles = headStyles(manyColors, { customCss: rules + fontFace });
		expect(styles[2]).toContain('.a{color:red}');
		expect(styles.slice(0, 3).join('').length).toBeLessThanOrEqual(GMAIL_CSS_LIMIT_CHARS);
	});

	it('are written out when author CSS alone is over the limit', () => {
		const customCss = `/*${'x'.repeat(GMAIL_CSS_LIMIT_CHARS)}*/`;
		expect(headStyles(manyColors, { customCss })[1]).toContain('{color:#ff0010!important}');
	});
});

describe('the dark colours of nested surfaces', () => {
	const colors = { darkBackgroundColor: '#1e293b', darkTextColor: '#fde68a' };
	const container = (content: object, ...items: EditorBlock[]): EditorBlock =>
		({ id: 'c', type: 'container', content: { items, ...content } }) as unknown as EditorBlock;
	const boxes = (block: EditorBlock) =>
		renderEmailHtml([block]).match(/ class="[^"]*owlat-dark-(?:box|ink) [^"]*"/g);

	it('share one set of rules, unless one holds the other', () => {
		const nested = container(colors, text);
		expect(boxes(container({}, nested, nested))).toEqual(
			Array(2).fill(' class="owlat-dark-box owlat-dark-box-1-1e293b-fde68a"')
		);
		const [, two] = headStyles([container({}, nested, nested)]) as [string, string];
		const [, one] = headStyles([container({}, nested)]) as [string, string];
		expect(two).toBe(one);
		const holding = container({}, container(colors, nested));
		expect(boxes(holding)?.map((name) => name.match(/box-(\d)/)?.[1])).toEqual(['2', '1']);
		// Outlook.com follows the last of two equal rules.
		const [, both] = headStyles([holding]) as [string, string];
		expect(both.indexOf('[data-ogsc] .owlat-dark-box-2-')).toBeLessThan(
			both.indexOf('[data-ogsc] .owlat-dark-box-1-')
		);
	});

	it('share it also with a highlight in one of them, and with the text colour of the theme', () => {
		const highlighted = {
			...text,
			content: {
				...text.content,
				textColor: '#b91c1c',
				html: '<span style="background-color:#fef08a">new</span>',
			},
		} as EditorBlock;
		const rules = (...items: EditorBlock[]) =>
			headStyles([container({}, ...items.map((item) => container(colors, item)))])[1];
		expect(rules(text, highlighted)).toBe(rules(highlighted, text));

		const { darkBackgroundColor } = colors;
		const white = container({ darkBackgroundColor, darkTextColor: '#ffffff' }, text);
		const inherited = container({ darkBackgroundColor }, text);
		const theme = { darkModeTextColor: '#FFFFFF' };
		expect(headStyles([container({}, inherited, white)], { theme })).toEqual(
			headStyles([container({}, white)], { theme })
		);
	});

	it('are left out for a value that is no colour', () => {
		const value = 'red}a{color:red';
		const invalid = container({ darkBackgroundColor: value, darkTextColor: value }, text);
		expect(headStyles([container({}, invalid)])).toEqual(headStyles([text]));
	});

	it('come whole or not at all, and never push author CSS out', () => {
		const many = Array.from({ length: 40 }, (_, i) =>
			container({ ...colors, darkTextColor: `#ff00${(i + 16).toString(16)}` }, text)
		);
		const customCss = `.a{color:red}/*${'x'.repeat(6_000)}*/`;
		const styles = headStyles([container({}, ...many)], { customCss });
		expect(styles.join('').length).toBeLessThanOrEqual(GMAIL_CSS_LIMIT_CHARS);
		expect(styles.at(-1)).toBe(customCss);
		const written = styles[1]!.match(/\{color:#ff00..!important\}/g)!;
		expect(written.length).toBeGreaterThan(0);
		for (const rule of new Set(written)) {
			expect(written.filter((other) => other === rule)).toHaveLength(2);
		}
	});
});

describe('the colour of a highlight', () => {
	const colored = (textColor: string, html: string) =>
		renderEmailHtml([{ ...text, content: { ...text.content, textColor, html } }] as EditorBlock[]);
	const highlight = '<span style="background-color:#fef08a">new</span>';

	it('is written out only where the block has a colour of its own', () => {
		expect(colored('#b91c1c', highlight)).toContain('--owlat-ink:#b91c1c');
		expect(colored('#333333', highlight)).not.toContain('--owlat-ink');
		expect(colored('#b91c1c', 'new')).not.toContain('--owlat-ink');
		const cell = '<table><tr><td bgcolor="#fef08a">new</td></tr></table>';
		expect(colored('#b91c1c', cell)).toContain('--owlat-ink:#b91c1c');
	});
});

describe('the outermost layout table', () => {
	const outerTable = (options?: RenderOptions) =>
		/<center>(<table[^>]*>)/.exec(renderEmailHtml([text], options))![1]!;

	it('follows the dark background and keeps its light one inline', () => {
		expect(outerTable({ theme: { backgroundColor: '#f4f4f5' } })).toMatch(
			/ class="body-bg" style="[^"]*background-color:#f4f4f5"/
		);
		const dark = headStyles([text])[1]!;
		const query = dark.slice(dark.indexOf('@media (prefers-color-scheme:dark){'));
		expect(query).toMatch(/^[^{]*\{\n[^{}]*\.body-bg[^{}]*\{background-color:#121212!important\}/);
	});
});

describe('custom CSS', () => {
	it.each([
		'</style><script>alert(1)</script>',
		'<</style>/style><script>alert(1)</script>',
		'<</STYLE\n>/STYLE ><script>alert(1)</script>',
		'<<<style>/style>/style><script>alert(1)</script>',
		'<@import x;/style><script>alert(1)</script>',
		'<expression(x)/style><script>alert(1)</script>',
		'<behavior:x;/style><script>alert(1)</script>',
		'\\</style\\><script>alert(1)</script>',
	])('cannot close its element: %s', (customCss) => {
		for (const minify of [false, true]) {
			const html = renderEmailHtml([text], { customCss, minify });
			expect(html.match(/<\/style/gi)).toHaveLength(
				renderEmailHtml([text], { minify }).match(/<\/style/gi)!.length + 1
			);
			expect(html).toMatch(/<\/style><\/head>/);
		}
	});

	it.each([
		['@import', '@import url(https://example.com/a.css);'],
		['@import', '@import"https://example.com/a.css";'],
		['@import', '@import/**/"https://example.com/a.css";'],
		['@import', '@imp@import x;ort url(https://example.com/a.css);'],
		['@import', '@importexpression(x) url(https://example.com/a.css);'],
		['@import', '@\\69mport "https://example.com/a.css";'],
		['@import', '@IMPOR\\000054 "https://example.com/a.css";'],
		['@import', '@i\\mport "https://example.com/a.css";'],
		['@import', '@i\\6<style>dport "https://example.com/a.css";'],
		['expression(', 'a{width:expression(alert(1))}'],
		['expression(', 'a{width:expexpression()ression(alert(1))}'],
		['expression(', 'a{width:e\\78 pression(alert(1))}'],
		['expression(', 'a{width:expression/**/(alert(1))}'],
		['behavior:', 'a{behavior:url(x.htc)}'],
		['behavior:', 'a{behav@import x;ior:url(x.htc)}'],
		['behavior:', 'a{be\\68 avior:url(x.htc)}'],
		['behavior:', 'a{behavior/**/:url(x.htc)}'],
		['-moz-binding:', 'a{-moz-bin-moz-binding:x;ding:url(x.xml)}'],
		['javascript:', 'a{background:url("java\\73 cript:alert(1)")}'],
		['javascript:', 'a{background:u\\72l(javascript:alert(1))}'],
	])('holds no %s after %s', (blocked, css) => {
		const plain = sanitizeCss(css)
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/\\([\da-f]{1,6})\s?|\\(.)/gi, (_escape, hex?: string, char?: string) =>
				hex ? String.fromCodePoint(parseInt(hex, 16)) : char!
			);
		expect(plain.toLowerCase()).not.toContain(blocked);
	});

	it('holds no blocked name put together by moving its web fonts out', () => {
		const customCss = 'a{behavior@font-face{}:url(x.htc);width:expression@font-face{}(1)}';
		const html = renderEmailHtml([text], { customCss });
		expect(html).not.toMatch(/behavior\s*:|expression\s*\(/);
	});

	it.each([
		'.a{color:red}\n.a>.b~c+d{content:"a > b"}',
		'@media (400px<=width<=700px){.a{color:red}}',
		'@media (width < 600px){.a{color:red}}',
		'@media (400px<width){.a{color:red}}',
		'@supports not (display:grid){.a{float:left}}',
		'.a::before{content:"1 < 2 <b> \\201C \\"x\\" \\\\"}',
		'html{scroll-behavior:smooth;overscroll-behavior:none;color:red}',
		'.behavior:hover,.import,#behavior:hover{color:red}',
		'.\\31 0px,.w-1\\/2,.md\\:flex{width:50%\\9}',
		'<!-- .a{color:red} -->',
		'/* @head-only */ .a{background:url("https://example.com/import.png?a=1&b=2")}',
	])('stays as written: %s', (css) => {
		expect(sanitizeCss(css)).toBe(css);
	});

	it('loses the element tags pasted with it, and shows a closing tag in a string', () => {
		expect(sanitizeCss('<style type="text/css">.a{color:red}</style>')).toBe('.a{color:red}');
		expect(sanitizeCss('.a{content:"</b>"}')).toBe('.a{content:"\\3c /b>"}');
	});
});
