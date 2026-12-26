import { describe, it, expect } from 'vitest';
import { inlineCss } from '../inliner';

describe('CSS Inliner', () => {
	it('should inline simple class styles onto elements', () => {
		const html = '<style>.foo{color:red;font-size:16px}</style><div class="foo">Hello</div>';
		const result = inlineCss(html);
		expect(result).toContain('style="color:red;font-size:16px"');
	});

	it('keeps a quoted value inside the style attribute', () => {
		const html = '<style>p{font-family:"Lora",serif}</style><p>a</p><p style="color:red">b</p>';
		const result = inlineCss(html);
		expect(result).toContain('<p style="font-family:&quot;Lora&quot;,serif">a</p>');
		expect(result).toContain('<p style="font-family:&quot;Lora&quot;,serif;color:red">b</p>');
		expect(inlineCss('<style>p{color:red" onclick="alert(1)}</style><p>a</p>')).toContain(
			'<p style="color:red&quot; onclick=&quot;alert(1)">a</p>'
		);
		const pattern = '<style>p{x:$& onclick=alert(1)}</style><p style="color:red">a</p>';
		expect(inlineCss(pattern)).toContain('<p style="x:$& onclick=alert(1);color:red">a</p>');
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

	it('writes a copy without `!important` for clients that drop such declarations', () => {
		const styleOf = (css: string, attributes = ''): string | undefined =>
			/<p[^>]* style="([^"]*)"/.exec(inlineCss(`<style>${css}</style><p${attributes}>a</p>`))?.[1];
		expect(styleOf('p{color:red !important}')).toBe('color:red;color:red !important');
		// Where it outranks a later rule, so does its copy.
		expect(styleOf('p{color:red!important;margin:0}.a{color:blue}', ' class="a"')).toBe(
			'margin:0;color:blue;color:red;color:red!important'
		);
		expect(styleOf('p{color:red!important}', ' style="color:blue"')).toBe('color:blue');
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

	it('leaves the resets of Outlook and of text sizes in the head', () => {
		const html =
			'<style>table,td{mso-table-lspace:0pt;mso-table-rspace:0pt;mso-line-height-rule:exactly;' +
			'-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}img{-ms-interpolation-mode:bicubic}</style>' +
			'<table><tr><td><img src="a.png"></td></tr></table>';
		expect(inlineCss(html)).toBe(html);
	});

	describe('border-collapse, for clients that read no <style>', () => {
		const collapsed = (body: string, css = ''): boolean[] =>
			[
				...inlineCss(`<style>table{border-collapse:collapse!important}${css}</style>${body}`)
					.split('</style>')[1]!
					.matchAll(/<table\b[^>]*>/g),
			].map(([tag]) => tag.includes('border-collapse:collapse!important'));

		it('is left out on a table where it changes nothing', () => {
			const plain = '<table cellspacing="0" border="0"><tr><td>a</td></tr></table>';
			expect(collapsed(plain)).toEqual([false]);
			expect(collapsed(`<!--[if mso]>${plain}<![endif]-->`)).toEqual([false]);
		});

		it.each([
			['a table without cellspacing', '<table><tr><td>a</td></tr></table>'],
			['a border attribute', '<table cellspacing="0" border="1"><tr><td>a</td></tr></table>'],
			['a bare border attribute', '<table cellspacing="0" border><tr><td>a</td></tr></table>'],
			[
				'a border on the table',
				'<table cellspacing="0" style="border:1px solid red"><tr><td>a</td></tr></table>',
			],
			[
				'padding on the table',
				'<table cellspacing="0" style="padding:9px"><tr><td>a</td></tr></table>',
			],
			[
				'a border on a cell',
				'<table cellspacing="0"><tr><td>a</td><td style="color:red;border-top:1px solid red">b</td></tr></table>',
			],
			[
				'a border on a row',
				'<table cellspacing="0"><tr style="border-bottom:1px solid red"><td>a</td></tr></table>',
			],
		])('is written on a table with %s', (_name, body) => {
			expect(collapsed(body)).toEqual([true]);
		});

		it('counts a border that a class draws', () => {
			const body = '<table cellspacing="0"><tr><td class="b">a</td></tr></table>';
			expect(collapsed(body, '.b{border:1px solid red}')).toEqual([true]);
		});

		it('tells nested tables apart', () => {
			const table = (style: string, inner: string) =>
				`<table cellspacing="0"><tr><td${style}>${inner}</td></tr></table>`;
			const bordered = ' style="border:1px solid red"';
			expect(collapsed(table('', table(bordered, 'a') + table('', 'b')))).toEqual([
				false,
				true,
				false,
			]);
			expect(collapsed(table(bordered, table('', 'a')))).toEqual([true, false]);
		});
	});
});
