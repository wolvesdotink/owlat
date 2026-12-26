import { describe, it, expect } from 'vitest';
import { renderMenuContent } from '../index';
import type { MenuBlockContent } from '@owlat/shared';
import type { RenderContext } from '../../../types';

const createCtx = (overrides?: Partial<RenderContext>): RenderContext => ({
	theme: { primaryColor: '#c4785a', fontFamily: 'Arial, sans-serif', backgroundColor: '#ffffff' },
	darkMode: false,
	isLightOnly: false,
	variableType: 'personalization',
	variableClass: 'personalization-variable',
	baseWidth: 600,
	preheaderText: '',
	title: '',
	breakpoint: 480,
	direction: 'ltr',
	fontUrls: [],
	customCss: '',
	variableValues: {},
	lang: 'en',
	assetBaseUrl: '',
	responsiveRules: [],
	globalRules: [],
	darkColorRules: [],
	nestedDarkRules: [],
	hasHighlightInk: false,
	warnings: [],
	...overrides,
});

const makeContent = (overrides?: Partial<MenuBlockContent>): MenuBlockContent => ({
	items: [
		{ label: 'Home', url: 'https://example.com' },
		{ label: 'About', url: 'https://example.com/about' },
		{ label: 'Contact', url: 'https://example.com/contact' },
	],
	align: 'center',
	...overrides,
});

const WIDTH = 552;

describe('renderMenuContent', () => {
	it('renders horizontal links with hrefs and labels', () => {
		const html = renderMenuContent(makeContent(), createCtx(), 'm1', WIDTH);
		expect(html).toContain('href="https://example.com"');
		expect(html).toContain('Home');
		expect(html).toContain('href="https://example.com/about"');
		expect(html).toContain('About');
		expect(html).toContain('Contact');
	});

	it('renders separator characters between items', () => {
		const html = renderMenuContent(makeContent({ separator: '|' }), createCtx(), 'm1', WIDTH);
		expect(html).toContain('|');
	});

	it('returns empty string for no items', () => {
		const html = renderMenuContent(makeContent({ items: [] }), createCtx(), 'm1', WIDTH);
		expect(html).toBe('');
	});

	it('renders plain table without hamburger markup when hamburgerOnMobile is false', () => {
		const html = renderMenuContent(
			makeContent({ hamburgerOnMobile: false }),
			createCtx(),
			'm1',
			WIDTH
		);
		expect(html).toContain('<table');
		expect(html).not.toContain('owlat-menu-');
		expect(html).not.toContain('<input');
	});

	describe('with hamburgerOnMobile', () => {
		const hamburger = makeContent({ hamburgerOnMobile: true });

		it('shows one normal menu and no control when no CSS is applied', () => {
			const html = renderMenuContent(hamburger, createCtx(), 'm1', WIDTH);
			expect(html).not.toContain('<style');
			expect(html.match(/>About</g)).toHaveLength(1);
			for (const input of html.match(/<input[^>]*>/g) ?? []) {
				expect(input).toContain('style="display:none');
			}
			expect(html.match(/<label[^>]*>/)?.[0]).toContain('display:none');
			expect(html.match(/<div class="owlat-menu-nav"[^>]*>/)?.[0]).not.toContain('display:none');
		});

		it('is closed on a phone until the toggle is checked', () => {
			const ctx = createCtx({ breakpoint: 420 });
			renderMenuContent(hamburger, ctx, 'm1', WIDTH);
			const css = ctx.globalRules.join('');
			expect(css).toContain('(max-width:420px)');
			expect(css).toContain('.owlat-menu-gate:checked~.owlat-menu-nav{display:none}');
			expect(css).toContain('.owlat-menu-toggle:checked~.owlat-menu-nav{display:block}');
			const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].map((m) => m[1]!);
			for (const selector of selectors) expect(selector).toMatch(/\.[\w-]+:checked/);
		});

		it('gives each menu its own toggle and shares the rules', () => {
			const ctx = createCtx();
			const first = renderMenuContent(hamburger, ctx, 'm1', WIDTH);
			const second = renderMenuContent(hamburger, ctx, 'm2', WIDTH);
			expect(first).toContain('for="owlat-menu-m1"');
			expect(first).toContain('id="owlat-menu-m1"');
			expect(second).toContain('for="owlat-menu-m2"');
			expect(second).toContain('id="owlat-menu-m2"');
			expect(ctx.globalRules).toHaveLength(1);
		});

		it('sends Outlook desktop the plain menu only', () => {
			const html = renderMenuContent(hamburger, createCtx(), 'm1', WIDTH);
			const outlook = html.replace(/<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g, '');
			expect(outlook).not.toMatch(/<input|<label|&#9776;/);
			expect(outlook).toContain('About');
		});
	});
});
