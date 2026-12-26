import { describe, it, expect } from 'vitest';
import { renderBlockFragment, renderEmailHtml } from '../renderer';
import type { EditorBlock } from '@owlat/shared';

describe('Gradient Background Support', () => {
	it('renders CSS gradient on button', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'button',
			content: {
				text: 'Gradient Button',
				url: 'https://example.com',
				backgroundColor: '#ff0000',
				textColor: '#ffffff',
				align: 'center',
				borderRadius: 8,
				paddingX: 24,
				paddingY: 12,
				backgroundGradient: {
					direction: 'to right',
					stops: [
						{ color: '#ff0000', position: 0 },
						{ color: '#0000ff', position: 100 },
					],
				},
			},
		};

		const html = renderBlockFragment(block);
		expect(html).toContain('linear-gradient(to right, #ff0000 0%, #0000ff 100%)');
		// Should also have solid fallback
		expect(html).toContain('background-color:#ff0000');
	});

	it('renders VML gradient fill for Outlook', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'button',
			content: {
				text: 'VML Gradient',
				url: 'https://example.com',
				backgroundColor: '#ff0000',
				textColor: '#ffffff',
				align: 'center',
				borderRadius: 8,
				paddingX: 24,
				paddingY: 12,
				buttonWidth: '200px',
				backgroundGradient: {
					direction: '135deg',
					stops: [
						{ color: '#ff0000', position: 0 },
						{ color: '#ff8800', position: 50 },
						{ color: '#0000ff', position: 100 },
					],
				},
			},
		};

		const html = renderBlockFragment(block);
		// VML should use first and last stop colors
		expect(html).toContain('v:fill');
		expect(html).toContain('type="gradient"');
		expect(html).toContain('color="#ff0000"');
		expect(html).toContain('color2="#0000ff"');
	});

	it('renders normal button when no gradient', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'button',
			content: {
				text: 'Normal',
				url: 'https://example.com',
				backgroundColor: '#333333',
				textColor: '#ffffff',
				align: 'center',
				borderRadius: 4,
				paddingX: 24,
				paddingY: 12,
				buttonWidth: '200px',
			},
		};

		const html = renderBlockFragment(block);
		expect(html).not.toContain('linear-gradient');
		expect(html).not.toContain('v:fill');
		expect(html).toContain('fillcolor="#333333"');
	});

	it('renders CSS gradient on container block', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'container',
			content: {
				items: [
					{
						id: 'item-1',
						type: 'text',
						content: {
							html: 'Hello',
							fontSize: 16,
							textColor: '#000',
							lineHeight: 1.5,
							blockType: 'paragraph',
						},
					},
				],
				backgroundColor: '#ff0000',
				maxWidth: 100,
				paddingTop: 0,
				paddingRight: 0,
				paddingBottom: 0,
				paddingLeft: 0,
				paddingLinked: true,
				marginTop: 0,
				marginRight: 0,
				marginBottom: 0,
				marginLeft: 0,
				borderWidth: 0,
				borderColor: '#000000',
				borderStyle: 'solid',
				borderRadius: 0,
				backgroundGradient: {
					direction: '135deg',
					stops: [
						{ color: '#ff0000', position: 0 },
						{ color: '#00ff00', position: 100 },
					],
				},
			},
		};

		const html = renderBlockFragment(block);
		expect(html).toContain('linear-gradient(135deg, #ff0000 0%, #00ff00 100%)');
		// Should also have solid bg fallback
		expect(html).toContain('background-color:#ff0000');
	});

	it('renders CSS gradient on hero block', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'hero',
			content: {
				backgroundImage: '',
				backgroundPosition: 'center',
				backgroundSize: 'cover',
				height: 400,
				mode: 'fixed-height',
				verticalAlign: 'middle',
				items: [],
				backgroundGradient: {
					direction: 'to bottom',
					stops: [
						{ color: '#000000', position: 0 },
						{ color: '#ffffff', position: 100 },
					],
				},
			},
		};

		const html = renderBlockFragment(block);
		expect(html).toContain('linear-gradient(to bottom, #000000 0%, #ffffff 100%)');
	});

	it('renders hero with gradient + background image', () => {
		const block: EditorBlock = {
			id: '1',
			type: 'hero',
			content: {
				backgroundImage: 'https://example.com/hero.jpg',
				backgroundPosition: 'center',
				backgroundSize: 'cover',
				height: 400,
				mode: 'fixed-height',
				verticalAlign: 'middle',
				items: [],
				backgroundGradient: {
					direction: 'to right',
					stops: [
						{ color: '#ff0000', position: 0 },
						{ color: '#0000ff', position: 100 },
					],
				},
			},
		};

		const html = renderBlockFragment(block);
		// Both gradient and background image should be present
		expect(html).toContain('linear-gradient(to right, #ff0000 0%, #0000ff 100%)');
		expect(html).toContain('background-image:url');
		expect(html).toContain('hero.jpg');
	});
});

describe('Solid colour under a gradient', () => {
	const stops = (...colors: string[]) => ({
		direction: 'to right',
		stops: colors.map((color, i) => ({ color, position: i * 50 })),
	});
	const text = (textColor?: string, content: object = {}) => ({
		id: 't',
		type: 'text',
		content: { html: 'Hello', blockType: 'paragraph', textColor, ...content },
	});
	const button = {
		id: 'b',
		type: 'button',
		content: { text: 'Go', url: '#', textColor: '#ffffff' },
	};
	const container = (backgroundGradient: object, items: object[], content: object = {}) =>
		({
			id: 'c',
			type: 'container',
			content: { items, backgroundGradient, ...content },
		}) as unknown as EditorBlock;
	/** The solid colour of the section around `block`. */
	const colorOf = (block: EditorBlock, options?: Parameters<typeof renderBlockFragment>[1]) =>
		/^<table[^>]*?background-color:([^;"]*)/.exec(renderBlockFragment(block, options))?.[1];

	const LIGHT_TO_DARK = stops('#e0f2fe', '#0369a1', '#0c4a6e');

	it('is the stop that contrasts most with the text', () => {
		expect(colorOf(container(LIGHT_TO_DARK, [text('#ffffff')]))).toBe('#0c4a6e');
		expect(colorOf(container(LIGHT_TO_DARK, [text('#1f2937')]))).toBe('#e0f2fe');
	});

	it('keeps the least readable of several text colours as readable as it can', () => {
		const items = [text('#ffffff'), text('#fde047')];
		expect(colorOf(container(stops('#fef9c3', '#3f6212'), items))).toBe('#3f6212');
	});

	it('takes a text colour that comes from the theme', () => {
		const theme = { bodyTextColor: '#ffffff' };
		expect(colorOf(container(LIGHT_TO_DARK, [text()]), { theme })).toBe('#0c4a6e');
	});

	it('ignores text on a background of its own', () => {
		const card = text('#111111', { backgroundColor: '#ffffff' });
		const columns = {
			id: 'cols',
			type: 'columns',
			content: {
				columnCount: 2,
				ratio: 'equal',
				columns: [[text('#111111')], [text('#ffffff')]],
				columnStyles: [{ backgroundColor: '#ffffff' }, {}],
			},
		};
		expect(colorOf(container(LIGHT_TO_DARK, [card, columns, button]))).toBe('#0c4a6e');
	});

	it('counts text in nested columns, unless they draw a background of their own', () => {
		const columns = (extra: object = {}) => ({
			id: 'cols',
			type: 'columns',
			content: { columnCount: 1, ratio: 'equal', columns: [[text('#111111')]], ...extra },
		});
		const gradient = stops('#0c4a6e', '#e0f2fe');
		expect(colorOf(container(gradient, [columns()]))).toBe('#e0f2fe');
		const card = columns({ backgroundColor: '#ffffff' });
		expect(colorOf(container(gradient, [card, button]))).toBe('#0c4a6e');
	});

	it('is the first stop by position without text to compare with', () => {
		const gradient = {
			direction: 'to right',
			stops: [
				{ color: '#0c4a6e', position: 100 },
				{ color: '#e0f2fe', position: 0 },
			],
		};
		expect(colorOf(container(gradient, [button]))).toBe('#e0f2fe');
		expect(colorOf(container(gradient, [text('currentColor')]))).toBe('#e0f2fe');
		expect(colorOf(container(stops('transparent', '#0c4a6e'), [button]))).toBe('#0c4a6e');
	});

	it('is the author’s own colour when there is one', () => {
		const block = container(LIGHT_TO_DARK, [text('#ffffff')], { backgroundColor: '#7c2d12' });
		expect(colorOf(block)).toBe('#7c2d12');
		expect(renderBlockFragment(block)).not.toContain('background-color:#0c4a6e');
	});

	it('compares colours in any notation', () => {
		const gradient = stops('hsl(0, 0%, 100%)', 'navy', '#777');
		expect(colorOf(container(gradient, [text('white')]))).toBe('#000080');
		expect(colorOf(container(gradient, [text('rgb(0, 0, 0)')]))).toBe('#ffffff');
	});

	it('compares a see-through stop as it looks on the page', () => {
		const gradient = stops('rgba(0,0,0,0.9)', 'rgba(255,255,255,0.1)');
		expect(colorOf(container(gradient, [text('#ffffff')]))).toBe('#191919');
		const theme = { backgroundColor: '#000000' };
		expect(colorOf(container(gradient, [text('#ffffff')]), { theme })).toBe('#000000');
	});

	it.each(['transparent', 'rgba(0,0,0,0.05)'])('sees a %s page as light, not black', (page) => {
		const gradient = stops('rgba(255,255,255,0.1)', '#c4785a');
		const theme = { backgroundColor: page };
		expect(colorOf(container(gradient, [text('#ffffff')]), { theme })).toBe('#c4785a');
	});

	it('is left out when the text reads best on the page itself', () => {
		const gradient = stops('#0c4a6e', 'transparent');
		expect(colorOf(container(gradient, [text('#111111')]))).toBeUndefined();
		expect(colorOf(container(gradient, [text('#ffffff')]))).toBe('#0c4a6e');
	});

	it('is left out when a stop cannot be read', () => {
		const gradient = stops('#0c4a6e', 'color-mix(in srgb, red, blue)');
		expect(colorOf(container(gradient, [text('#ffffff')]))).toBeUndefined();
	});

	it('stands in for a transparent button fill, also under the Outlook shape', () => {
		const html = renderBlockFragment({
			...button,
			content: {
				...button.content,
				align: 'full',
				borderRadius: 8,
				backgroundColor: 'transparent',
				backgroundGradient: LIGHT_TO_DARK,
			},
		} as unknown as EditorBlock);
		expect(html).toContain('background-color:#0c4a6e;');
		expect(html).toContain('fillcolor="#0c4a6e"');
		expect(html).toContain('<v:fill type="gradient" color="#e0f2fe" color2="#0c4a6e"');
	});
});

describe('A gradient on a full-width section', () => {
	const backgroundGradient = {
		direction: 'to right',
		stops: [
			{ color: '#e0f2fe', position: 0 },
			{ color: '#0c4a6e', position: 100 },
		],
	};
	const CSS = 'background:linear-gradient(to right, #e0f2fe 0%, #0c4a6e 100%)';
	const text = { id: 't', type: 'text', content: { html: 'Hi', textColor: '#ffffff' } };
	const block = (content: object = {}, type = 'container') =>
		({
			id: 'c',
			type,
			content: { items: [text], html: 'Hi', fullWidth: true, backgroundGradient, ...content },
		}) as unknown as EditorBlock;
	/** The attributes of the table that spans the window. */
	const section = (content?: object, type?: string) =>
		/^<table([^>]*)>/.exec(renderBlockFragment(block(content, type)))![1]!;

	it('is on the outer table, over the solid colour its text reads best on', () => {
		expect(section()).toContain(`style="background-color:#0c4a6e;${CSS}" class="owlat-own-bg"`);
		expect(section({ textColor: '#ffffff' }, 'text')).toContain(`background-color:#0c4a6e;${CSS}`);
		expect(section({ backgroundColor: '#7c2d12' })).toContain(`background-color:#7c2d12;${CSS}`);
	});

	it('lies under a background image', () => {
		const image = section({ backgroundImage: 'https://example.com/a.png' });
		expect(image).toContain(`background-color:#0c4a6e;${CSS};background-image:url(`);
	});

	it('gives way to the dark background of its block', () => {
		const dark = { darkBackgroundColor: '#1e293b' };
		const flat = '.owlat-dark-flat{background-image:none!important}';
		for (const fullWidth of [true, false]) {
			expect(section({ ...dark, fullWidth })).toMatch(/class="[^"]*\bowlat-dark-flat\b/);
		}
		expect(renderEmailHtml([block(dark)])).toContain(`@media (prefers-color-scheme:dark){${flat}}`);
		expect(renderEmailHtml([block(dark)], { darkMode: true })).toContain(`\n${flat}`);
		// The picture is not part of the colours.
		expect(section({ ...dark, backgroundImage: 'https://example.com/a.png' })).not.toContain(
			'owlat-dark-flat'
		);
		expect(section({ ...dark, backgroundGradient: undefined })).not.toContain('owlat-dark-flat');
	});

	it('stays off the section of a hero and a button, which paint their own', () => {
		expect(section({}, 'hero')).not.toContain('gradient');
		expect(section({ text: 'Go', url: '#', align: 'center' }, 'button')).not.toContain('gradient');
	});
});
