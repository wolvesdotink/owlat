import { describe, it, expect } from 'vitest';
import { inlineCss } from '../inliner';

describe('CSS Inliner', () => {
	it('should inline simple class styles onto elements', () => {
		const html = '<style>.foo{color:red;font-size:16px}</style><div class="foo">Hello</div>';
		const result = inlineCss(html);
		expect(result).toContain('style="color:red;font-size:16px"');
	});

	it('should inline element selector styles', () => {
		const html = '<style>p{color:blue}</style><p>Hello</p>';
		const result = inlineCss(html);
		expect(result).toContain('style="color:blue"');
	});

	it('should preserve existing inline styles (higher priority)', () => {
		const html =
			'<style>.foo{color:red;font-size:16px}</style><div class="foo" style="color:blue">Hello</div>';
		const result = inlineCss(html);
		// Existing color:blue should override, but font-size:16px should be added
		expect(result).toContain('font-size:16px');
		expect(result).toContain('color:blue');
	});

	it('should not inline styles from @media blocks', () => {
		const html =
			'<style>@media(max-width:480px){.foo{color:red}}</style><div class="foo">Hello</div>';
		const result = inlineCss(html);
		// Should NOT inline the media query rule
		expect(result).not.toContain('style="color:red"');
	});

	it('should not inline pseudo-selector rules', () => {
		const html = '<style>a:hover{color:red}</style><a href="#">Hello</a>';
		const result = inlineCss(html);
		// The <a> tag should NOT get an inline style from a:hover rule
		expect(result).toContain('<a href="#"');
		expect(result).not.toContain('<a href="#" style=');
	});

	it('should skip animation properties', () => {
		const html =
			'<style>.animated{animation:fadeIn 1s;color:red}</style><div class="animated">Hello</div>';
		const result = inlineCss(html);
		// color:red should be inlined, but animation should not be in the inline style
		const inlineStyle = result.match(/style="([^"]*)"/)?.[1] || '';
		expect(inlineStyle).toContain('color:red');
		expect(inlineStyle).not.toContain('animation');
	});

	it('treats elements that repeat a tag and classes alike, whatever they already carry', () => {
		const html =
			'<style>.a { color: red; padding: 4px } td { color: blue }</style>' +
			'<p class="a">1</p><p class="a" style="color: green">2</p><td class="a">3</td><p>4</p><P class="a">5</P>';
		const out = inlineCss(html);
		const styles = [...out.matchAll(/<(\w+)([^>]*)>(\d)/g)].map(([, tag, attrs, n]) => [
			`${tag}${n}`,
			/style="([^"]*)"/.exec(attrs!)?.[1]?.replace(/\s+/g, '') ?? null,
		]);
		expect(styles).toEqual([
			['p1', 'color:red;padding:4px'],
			['p2', 'padding:4px;color:green'],
			['td3', 'color:red;padding:4px;color:blue'],
			['p4', null],
			['P5', 'color:red;padding:4px'],
		]);
	});

	it('should handle html with no style tag', () => {
		const html = '<div class="foo">Hello</div>';
		const result = inlineCss(html);
		expect(result).toBe(html);
	});

	it('should handle multiple matching rules', () => {
		const html =
			'<style>td{color:red} .highlight{font-weight:bold}</style><td class="highlight">Hello</td>';
		const result = inlineCss(html);
		expect(result).toContain('color:red');
		expect(result).toContain('font-weight:bold');
	});

	it('should preserve the <style> block (for media queries etc.)', () => {
		const html =
			'<style>.foo{color:red}@media(max-width:480px){.bar{color:blue}}</style><div class="foo">Hello</div>';
		const result = inlineCss(html);
		expect(result).toContain('<style>');
		expect(result).toContain('@media');
	});

	it('reads every <style> in the head, later ones winning', () => {
		const html =
			'<head><style>p{color:red;margin:0}</style><style>.a{color:blue}</style></head>' +
			'<body><style>.a{padding:9px}</style><p class="a">Hi</p></body>';
		expect(inlineCss(html)).toContain('<p class="a" style="color:red;margin:0;color:blue">');
	});

	it('keeps a broken <style> from hiding the rules of the others', () => {
		const html =
			'<style>p{color:red}</style><style>@media screen{.x{color:blue}</style><style>p{margin:0}</style><p>Hi</p>';
		expect(inlineCss(html)).toContain('<p style="color:red;margin:0">');
	});

	it('honours @head-only for a selector that another <style> also sets', () => {
		const html =
			'<style>a{color:blue}</style><style>/* @head-only */ a{color:red}</style><a href="#">x</a>';
		expect(inlineCss(html)).toBe(html);
	});
});
