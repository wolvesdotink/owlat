import { describe, it, expect } from 'vitest';
import { renderEmailHtml, renderBlockFragment } from '../renderer';
import type { EditorBlock } from '@owlat/shared';

describe('Global Block Defaults (blockDefaults)', () => {
	it('applies blockDefaults to a divider block', () => {
		const blocks: EditorBlock[] = [
			{
				id: '1',
				type: 'divider',
				content: {
					color: '#000',
					thickness: 1,
					width: 100,
					style: 'solid',
				},
			},
		];

		const html = renderEmailHtml(blocks, {
			theme: {
				blockDefaults: {
					divider: { color: '#e5e7eb', thickness: 2 },
				},
			},
		});

		// Block-level color (#000) should override default (#e5e7eb)
		expect(html).toContain('#000');
	});

	it('uses blockDefaults when block-level value is undefined', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'spacer',
			content: {
				height: 20,
			},
		};

		const html = renderBlockFragment(block, {
			theme: {
				blockDefaults: {
					spacer: { backgroundColor: '#f0f0f0' },
				},
			},
		});

		expect(html).toContain('#f0f0f0');
	});

	it('block-level values override blockDefaults', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'spacer',
			content: {
				height: 40,
				backgroundColor: '#ff0000',
			},
		};

		const html = renderBlockFragment(block, {
			theme: {
				blockDefaults: {
					spacer: { backgroundColor: '#f0f0f0', height: 20 },
				},
			},
		});

		// Block value should win
		expect(html).toContain('#ff0000');
		expect(html).toContain('40px');
	});

	it('buttonDefaults override blockDefaults for button blocks', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'button',
			content: {
				text: 'Click',
				url: 'https://example.com',
				backgroundColor: '',
				textColor: '#ffffff',
				align: 'center',
				borderRadius: 4,
				paddingX: 24,
				paddingY: 12,
			},
		};

		const html = renderBlockFragment(block, {
			theme: {
				blockDefaults: {
					button: { backgroundColor: '#111111' },
				},
				buttonDefaults: {
					backgroundColor: '#222222',
				},
			},
		});

		// buttonDefaults should override blockDefaults
		expect(html).toContain('#222222');
	});

	it('headingDefaults apply when block has no explicit fontSize', () => {
		const block = {
			id: '1',
			type: 'text',
			content: {
				html: '<h1>Title</h1>',
				blockType: 'h1',
				fontSize: undefined,
				textColor: '',
			},
		} as unknown as EditorBlock;

		const html = renderBlockFragment(block, {
			theme: {
				blockDefaults: {
					text: { fontSize: 14 },
				},
				headingDefaults: {
					h1: { fontSize: 32 },
				},
			},
		});

		expect(html).toContain('32px');
	});
});

describe('the heading font of the theme', () => {
	const LORA = "'Lora', Georgia, serif";
	const INLINE = 'font-family:&#39;Lora&#39;, Georgia, serif';
	const theme = { fontFamily: 'Arial, sans-serif', headingFontFamily: LORA };
	const text = (html: string, content: object = {}) =>
		({ id: 't', type: 'text', content: { html, blockType: 'paragraph', ...content } }) as unknown;
	const heading = (content: object = {}) => text('Title', { blockType: 'h2', ...content });
	const inside = {
		column: (item: unknown) => ({
			type: 'columns',
			content: { columnCount: 2, ratio: 'equal', columns: [[item], []] },
		}),
		container: (item: unknown) => ({ type: 'container', content: { items: [item] } }),
		hero: (item: unknown) => ({ type: 'hero', content: { height: 200, items: [item] } }),
		accordion: (item: unknown) => ({
			type: 'accordion',
			content: { sections: [{ id: 's', title: 'Section', items: [item] }] },
		}),
	};
	const render = (block: unknown, options: object = {}) =>
		renderEmailHtml([{ id: 'b', ...(block as object) }] as EditorBlock[], { theme, ...options });
	/** Declarations of the element around `label`. */
	const styleOf = (html: string, label: string): string =>
		/style="([^"]*)"[^<]*$/.exec(html.slice(0, html.indexOf(`>${label}<`)))?.[1] ?? '';

	it.each(['h1', 'h2', 'h3'])('is the font of an %s block', (blockType) => {
		expect(styleOf(render(heading({ blockType })), 'Title')).toContain(INLINE);
	});

	it.each(Object.entries(inside))('reaches a heading in a %s', (_name, wrap) => {
		expect(styleOf(render(wrap(heading())), 'Title')).toContain(INLINE);
	});

	it.each(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])('reaches an %s inside a text block', (tag) => {
		const source = text(`<${tag} align="center">Title</${tag}><p>Body</p>`);
		const html = render(source, { inlineCss: false });
		expect(html).toContain(`<${tag} align="center" style="${INLINE}">Title</${tag}>`);
		expect(html).toContain('<p style="margin:1em 0">Body</p>');
	});

	it('keeps the other styles of a heading inside a text block, and a font of its own', () => {
		const html = render(
			text(
				'<h2 style="color:#ff0000">Red</h2><h2 style="font-family:Verdana">Own</h2><h2>{{name}}</h2>'
			),
			{ inlineCss: false }
		);
		expect(styleOf(html, 'Red')).toBe(`${INLINE};color:#ff0000`);
		expect(styleOf(html, 'Own')).toMatch(/font-family:Verdana$/);
		expect(styleOf(html, '{{name}}')).toBe(INLINE);
	});

	it('gives way to the font of the block, for headings inside its text too', () => {
		expect(render(heading({ fontFamily: 'Verdana' }))).not.toContain(INLINE);
		expect(render(text('<h2>Title</h2>', { fontFamily: 'Verdana' }))).not.toContain(INLINE);
	});

	it('is joined by the defaults of the heading level', () => {
		const style = styleOf(
			render(heading(), { theme: { ...theme, headingDefaults: { h2: { fontSize: 33 } } } }),
			'Title'
		);
		expect(style).toContain('font-size:33px');
		expect(style).toContain(INLINE);
	});

	it('leaves paragraphs in the body font', () => {
		expect(render(text('<p>Body</p>'))).not.toContain(INLINE);
	});

	it('changes nothing when unset or the same as the body font', () => {
		const blocks = [heading(), text('<h2>Title</h2><p>Body</p>'), inside.hero(heading())];
		for (const block of blocks) {
			const without = render(block, { theme: { fontFamily: LORA } });
			const same = render(block, { theme: { fontFamily: LORA, headingFontFamily: LORA } });
			expect(same).toBe(without);
			expect(without).not.toMatch(/<h2[^>]*font-family/);
		}
	});
});
