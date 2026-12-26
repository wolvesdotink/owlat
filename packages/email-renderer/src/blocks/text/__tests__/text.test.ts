import { describe, it, expect } from 'vitest';
import { textModule } from '../index';
import type { TextBlockContent } from '@owlat/shared';
import type { RenderArgs } from '../../_module';
import type { RenderContext } from '../../../types';

const ctx = { linkTransform: undefined, theme: {} } as RenderContext;
const args = (
	content: TextBlockContent,
	placement: 'root' | 'column' = 'root'
): RenderArgs<'text'> => ({
	block: { id: 'b1', type: 'text', content },
	content,
	ctx,
	width: 600,
	placement,
	walk: () => '',
});

describe('textModule.html (root)', () => {
	it('renders text with correct styles', () => {
		const content: TextBlockContent = {
			html: '<p>Hello World</p>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#333333',
		};
		const result = textModule.html(args(content));
		expect(result).toContain('font-size:16px');
		expect(result).toContain('color:#333333');
		expect(result).toContain('line-height:1.5');
		expect(result).toContain('<p style="margin:1em 0">Hello World</p>');
	});

	it('includes text-align when not left', () => {
		const result = textModule.html(
			args({
				html: '<p>Centered</p>',
				blockType: 'paragraph',
				fontSize: 14,
				textColor: '#000',
				textAlign: 'center',
			})
		);
		expect(result).toContain('text-align:center');
	});

	it('omits text-align for left alignment at root', () => {
		const result = textModule.html(
			args({
				html: '<p>Left</p>',
				blockType: 'paragraph',
				fontSize: 14,
				textColor: '#000',
				textAlign: 'left',
			})
		);
		expect(result).not.toContain('text-align');
	});

	it('uses custom line height', () => {
		const result = textModule.html(
			args({
				html: '<p>Text</p>',
				blockType: 'paragraph',
				fontSize: 14,
				textColor: '#000',
				lineHeight: 2,
			})
		);
		expect(result).toContain('line-height:2');
	});

	it('emits semantic heading tag for h1/h2/h3', () => {
		const result = textModule.html(
			args({ html: 'Heading', blockType: 'h2', fontSize: 24, textColor: '#000' })
		);
		expect(result).toContain('<h2');
		expect(result).toContain('margin:0');
	});
});

describe('textModule.html (column)', () => {
	it('fuses styles into the column-cell td', () => {
		const content: TextBlockContent = {
			html: '<span>x</span>',
			blockType: 'paragraph',
			fontSize: 14,
			textColor: '#000',
			textAlign: 'left',
		};
		const result = textModule.html(args(content, 'column'));
		// At column placement, text-align:left IS emitted (Outlook needs it explicit).
		expect(result).toContain('text-align:left');
		expect(result).toContain('padding:8px 0');
	});
});

describe('textModule.html — paragraph and list margins', () => {
	const render = (html: string, extra: Partial<RenderContext> = {}) =>
		textModule.html({
			...args({ html, blockType: 'paragraph', fontSize: 16, textColor: '#000' }),
			ctx: { ...ctx, ...extra },
		});

	it('writes the margins browsers give paragraphs and lists', () => {
		expect(render('<p>One</p>')).toContain('<p style="margin:1em 0">One</p>');
		for (const tag of ['ul', 'ol']) {
			// Word reads a left margin of 0 as no room for the bullets.
			expect(render(`<${tag}><li>One</li></${tag}>`)).toContain(
				`<${tag} style="margin-top:1em;margin-bottom:1em"><li>One</li></${tag}>`
			);
		}
	});

	it('gives a list inside another none, and the one after it the full margin', () => {
		const html = render('<ul><li>A<ol><li>B</li></ol></li></ul><ul><li>C</li></ul>');
		expect(html.match(/<[uo]l[^>]*>/g)).toEqual([
			'<ul style="margin-top:1em;margin-bottom:1em">',
			'<ol style="margin-top:0;margin-bottom:0">',
			'<ul style="margin-top:1em;margin-bottom:1em">',
		]);
	});

	it("lets the author's own margins win", () => {
		expect(render('<p style="margin:0 0 8px;color:#111111">One</p>')).toContain(
			'<p style="margin:0 0 8px;color:#111111">One</p>'
		);
		expect(render('<ul style="margin:0 0 0 20px"><li>One</li></ul>')).toContain(
			'<ul style="margin:0 0 0 20px">'
		);
		expect(render('<p style="margin-top:0">One</p>')).toContain(
			'<p style="margin:1em 0;margin-top:0">One</p>'
		);
	});

	it('leaves margins to custom CSS that sets some, which an inline style would beat', () => {
		expect(render('<p>One</p>', { customCss: 'p{margin:0}' })).toContain('<p>One</p>');
		expect(render('<p>One</p>', { customCss: 'p{color:red}' })).toContain('margin:1em 0');
	});
});

describe('textModule.html — postal address marker', () => {
	const address: TextBlockContent = {
		html: '1 Example Street',
		blockType: 'paragraph',
		fontSize: 12,
		textColor: '#000',
		postalAddress: true,
	};

	it('marks the block that prints the postal address, in either placement', () => {
		expect(textModule.html(args(address))).toMatch(/^<div data-owlat-postal-address style=/);
		expect(textModule.html(args(address, 'column'))).toContain(
			'<td data-owlat-postal-address style='
		);
	});

	it('leaves every other text block unmarked', () => {
		const { postalAddress: _flag, ...plain } = address;
		expect(textModule.html(args(plain))).not.toContain('data-owlat-postal-address');
	});
});

describe('textModule.html — sanitization (stored XSS)', () => {
	// The text block's `html` is author-supplied and is emitted verbatim into
	// outbound email HTML AND the non-sandboxed in-app editor canvas. It must be
	// scrubbed at the render boundary just like the rawHtml block.

	it('strips <script> tags from text HTML (root)', () => {
		const content: TextBlockContent = {
			html: '<p>Hi</p><script>alert(1)</script>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		expect(result).not.toContain('<script>');
		expect(result).not.toContain('alert(1)');
		// Benign content survives.
		expect(result).toContain('<p style="margin:1em 0">Hi</p>');
	});

	it('strips event-handler attributes like onerror from <img> (root)', () => {
		const content: TextBlockContent = {
			html: '<img src="x" onerror="alert(1)">',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		expect(result).not.toContain('onerror');
		expect(result).not.toContain('alert(1)');
	});

	it('neutralizes javascript: URLs in anchor href (root)', () => {
		const content: TextBlockContent = {
			html: '<a href="javascript:alert(1)">x</a>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		expect(result).not.toContain('javascript:');
	});

	it('strips <iframe> from text HTML (root)', () => {
		const content: TextBlockContent = {
			html: '<iframe src="https://evil.example"></iframe>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		expect(result).not.toContain('<iframe');
	});

	it('strips event-handler attributes at column placement too', () => {
		const content: TextBlockContent = {
			html: '<img src="x" onerror="alert(1)">',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content, 'column'));
		expect(result).not.toContain('onerror');
		expect(result).not.toContain('alert(1)');
	});

	it('survives nested-concatenation script smuggling (parser, not regex)', () => {
		const content: TextBlockContent = {
			html: '<scr<script>ipt>alert(1)</scr</script>ipt>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		expect(result.toLowerCase()).not.toContain('<script');
	});

	it('preserves variable placeholders ({{firstName}}) and the variable-tag class', () => {
		const content: TextBlockContent = {
			html: '<span class="variable-tag" data-variable="firstName">{{firstName}}</span>',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#000',
		};
		const result = textModule.html(args(content));
		// The {{...}} placeholder must survive so downstream personalize() works.
		expect(result).toContain('{{firstName}}');
		expect(result).toContain('variable-tag');
	});
});

describe('textModule.html (nested heading)', () => {
	const heading = (extra: Partial<TextBlockContent> = {}): TextBlockContent => ({
		html: 'Title',
		blockType: 'h2',
		fontSize: 24,
		textColor: '#000',
		...extra,
	});

	it('is as bold as the same heading at the root', () => {
		const element = (placement: 'root' | 'column') =>
			/<h2 .*<\/h2>/.exec(textModule.html(args(heading(), placement)))?.[0];
		expect(element('column')).toBeDefined();
		expect(element('column')).toBe(element('root'));
	});

	it('keeps a weight the author set, and leaves paragraphs alone', () => {
		const light = textModule.html(args(heading({ fontWeight: 300 }), 'column'));
		expect(light).toContain('font-weight:300');
		expect(light).not.toContain('font-weight:bold');
		const paragraph = textModule.html(args(heading({ blockType: 'paragraph' }), 'column'));
		expect(paragraph).not.toContain('font-weight');
	});
});

describe('textModule.html — long addresses', () => {
	const breaks = 'word-break:break-word;word-wrap:anywhere';
	const url = 'https://example.com/a/long/address';
	const html = (content: Partial<TextBlockContent>, placement: 'root' | 'column') =>
		textModule.html(
			args({ html: url, blockType: 'paragraph', ...content } as TextBlockContent, placement)
		);

	it.each(['root', 'column'] as const)('break where they do not fit, at %s', (placement) => {
		expect(html({}, placement)).toContain(breaks);
		expect(html({ blockType: 'h2' }, placement)).toMatch(new RegExp(`<h2[^>]*${breaks}`));
		expect(html({ html: `<a href="${url}">Open</a>` }, placement)).not.toContain('word-');
	});
});
