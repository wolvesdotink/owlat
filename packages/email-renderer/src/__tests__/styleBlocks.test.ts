import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { GMAIL_CSS_LIMIT_CHARS } from '@owlat/shared/emailLimits';
import { registerBlock, unregisterBlock } from '../blocks';
import { blockFixtures } from '../preview/fixtures';
import { renderEmailHtml } from '../renderer';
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
			'.owlat-hide-desktop{display:none!important',
			'{font-size:20px!important}',
			'.owlat-data-table thead{display:none!important}',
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
