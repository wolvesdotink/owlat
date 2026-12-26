import { describe, it, expect } from 'vitest';
import { GMAIL_CLIP_BYTES } from '@owlat/shared/emailLimits';
import { renderEmailHtml, renderBlockFragment } from '../renderer';
import type { RenderOptions } from '../types';
import type {
	ButtonBlockContent,
	ColumnItem,
	ContainerItem,
	EditorBlock,
	ImageBlockContent,
	TextBlockContent,
} from '@owlat/shared';

const textBlock: EditorBlock = {
	id: '1',
	type: 'text',
	content: {
		html: '<p>Hello World</p>',
		blockType: 'paragraph',
		fontSize: 16,
		textColor: '#333333',
	},
};

const imageBlock: EditorBlock = {
	id: '2',
	type: 'image',
	content: {
		src: 'https://example.com/img.jpg',
		alt: 'Test',
		width: 100,
		align: 'center',
	},
};

const buttonBlock: EditorBlock = {
	id: '3',
	type: 'button',
	content: {
		text: 'Click Me',
		url: 'https://example.com',
		backgroundColor: '#007bff',
		textColor: '#ffffff',
		align: 'center',
		borderRadius: 4,
		paddingX: 24,
		paddingY: 12,
	},
};

const dividerBlock: EditorBlock = {
	id: '4',
	type: 'divider',
	content: {
		color: '#cccccc',
		thickness: 1,
		width: 100,
		style: 'solid',
	},
};

const spacerBlock: EditorBlock = {
	id: '5',
	type: 'spacer',
	content: {
		height: 32,
	},
};

describe('renderEmailHtml', () => {
	it('produces a complete HTML document', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('<!DOCTYPE html>');
		expect(html).toContain('<html');
		expect(html).toContain('xmlns:v="urn:schemas-microsoft-com:vml"');
		expect(html).toContain('</html>');
		expect(html).toContain('<head>');
		expect(html).toContain('<body');
		expect(html).toContain('Hello World');
	});

	it('includes CSS resets in style block', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('<style>');
		expect(html).toContain('-webkit-text-size-adjust');
		expect(html).toContain('mso-table-lspace');
	});

	it('writes each reset once, in the head', () => {
		const html = renderEmailHtml([textBlock, buttonBlock]);
		const [head, body] = html.split('</head>') as [string, string];
		expect(head).toContain('table,td{mso-table-lspace:0pt;mso-table-rspace:0pt}');
		expect(body).not.toContain('mso-table-');
		// The outermost table passes the text size on to clients that drop the head.
		expect(body.match(/-webkit-text-size-adjust:100%/g)).toHaveLength(1);
	});

	it('keeps ten rows of three products well under the size Gmail clips', () => {
		const product = (i: number): ColumnItem[] => [
			{ ...imageBlock, id: `image-${i}` } as ColumnItem,
			{ ...textBlock, id: `text-${i}` } as ColumnItem,
			{ ...buttonBlock, id: `button-${i}` } as ColumnItem,
		];
		const rows = Array.from({ length: 10 }, (_, row): EditorBlock => ({
			id: `row-${row}`,
			type: 'columns',
			content: {
				columnCount: 3,
				ratio: 'equal',
				mobileStacking: true,
				columnGap: 16,
				columns: [0, 1, 2].map((column) => product(row * 3 + column)),
			},
		}));
		// Tracked links, a footer and longer copy come on top of this.
		expect(Buffer.byteLength(renderEmailHtml(rows))).toBeLessThan(0.9 * GMAIL_CLIP_BYTES);
	});

	it('includes Outlook conditional comments', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('<!--[if mso]>');
		expect(html).toContain('<![endif]-->');
		expect(html).toContain('o:OfficeDocumentSettings');
	});

	it('uses 600px max-width wrapper', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('max-width:600px');
	});

	it('renders multiple blocks', () => {
		const html = renderEmailHtml([textBlock, imageBlock, buttonBlock, dividerBlock, spacerBlock]);
		expect(html).toContain('Hello World');
		expect(html).toContain('https://example.com/img.jpg');
		expect(html).toContain('Click Me');
		expect(html).toContain('border-top:1px solid #cccccc');
		expect(html).toContain('height:32px');
	});

	it('applies custom theme', () => {
		const html = renderEmailHtml([textBlock], {
			theme: {
				backgroundColor: '#f5f5f5',
				fontFamily: 'Georgia, serif',
			},
		});
		expect(html).toContain('background-color:#f5f5f5');
		expect(html).toContain('Georgia, serif');
	});

	it('applies dark mode styles with default colors', () => {
		const html = renderEmailHtml([textBlock], { darkMode: true });
		expect(html).toContain('background-color:#121212');
		expect(html).toContain('color:#e4e4e7');
	});

	it('applies custom dark mode theme colors', () => {
		const html = renderEmailHtml([textBlock], {
			darkMode: true,
			theme: {
				darkModeBackgroundColor: '#1e1e2e',
				darkModeTextColor: '#f0f0f0',
				darkModeLinkColor: '#80b0ff',
			},
		});
		expect(html).toContain('background-color:#1e1e2e');
		expect(html).toContain('color:#f0f0f0');
		expect(html).toContain('color:#80b0ff');
	});

	it('includes variable styles for personalization type', () => {
		const html = renderEmailHtml([textBlock], {
			variableType: 'personalization',
		});
		expect(html).toContain('personalization-variable');
	});

	it('includes variable styles for data type', () => {
		const html = renderEmailHtml([textBlock], { variableType: 'data' });
		expect(html).toContain('data-variable');
	});

	it('returns empty blocks area for empty array', () => {
		const html = renderEmailHtml([]);
		expect(html).toContain('<!DOCTYPE html>');
		expect(html).toContain('</html>');
	});

	it('minifies output when requested', () => {
		const normal = renderEmailHtml([textBlock]);
		const minified = renderEmailHtml([textBlock], { minify: true });
		expect(minified.length).toBeLessThanOrEqual(normal.length);
		expect(minified).toContain('Hello World');
	});

	it('skips empty blocks', () => {
		const emptyImageBlock: EditorBlock = {
			id: 'empty',
			type: 'image',
			content: { src: '', alt: '', width: 100, align: 'center' },
		};
		const html = renderEmailHtml([emptyImageBlock]);
		expect(html).not.toContain('<img');
	});
});

describe('button section wrapper', () => {
	it('keeps the button fill off the full-width section wrapper', () => {
		const fragment = renderBlockFragment(buttonBlock);
		// The width:100% wrapper table must not carry the button's own
		// backgroundColor / borderRadius — that painted the whole section as one
		// giant button-colored band in preview while the editor showed a compact
		// centered button.
		const wrapperTag = fragment.slice(0, fragment.indexOf('>') + 1);
		expect(wrapperTag).toContain('width="100%"');
		expect(wrapperTag).not.toContain('background-color');
		expect(wrapperTag).not.toContain('border-radius');
		// The fill stays on the button itself.
		expect(fragment).toContain('background-color:#007bff');
		expect(fragment).toContain('border-radius:4px');
	});

	it('paints blockBackgroundColor (and only it) on the section wrapper', () => {
		const banded: EditorBlock = {
			...buttonBlock,
			content: { ...(buttonBlock.content as object), blockBackgroundColor: '#fef3c7' },
		} as EditorBlock;
		const fragment = renderBlockFragment(banded);
		const wrapperTag = fragment.slice(0, fragment.indexOf('>') + 1);
		expect(wrapperTag).toContain('background-color:#fef3c7');
		expect(wrapperTag).not.toContain('#007bff');
	});

	it('keeps a button gradient off the section wrapper', () => {
		const gradientButton: EditorBlock = {
			...buttonBlock,
			content: {
				...(buttonBlock.content as ButtonBlockContent),
				backgroundGradient: {
					direction: 'to bottom',
					stops: [
						{ color: '#ff0000', position: 0 },
						{ color: '#0000ff', position: 100 },
					],
				},
			},
		} as EditorBlock;
		const fragment = renderBlockFragment(gradientButton);
		const wrapperTag = fragment.slice(0, fragment.indexOf('>') + 1);
		expect(wrapperTag).not.toContain('gradient');
	});
});

describe('renderBlockFragment', () => {
	it('returns HTML fragment without document wrapper', () => {
		const fragment = renderBlockFragment(textBlock);
		expect(fragment).not.toContain('<!DOCTYPE');
		expect(fragment).not.toContain('<html');
		expect(fragment).toContain('Hello World');
		expect(fragment).toContain('<table');
	});

	it('returns section-wrapped block', () => {
		const fragment = renderBlockFragment(buttonBlock);
		expect(fragment).toContain('Click Me');
		expect(fragment).toContain('table');
	});
});

describe('columns block', () => {
	it('renders columns with inline-block layout', () => {
		const columnsBlock: EditorBlock = {
			id: 'cols',
			type: 'columns',
			content: {
				columnCount: 2 as const,
				ratio: 'equal',
				mobileStacking: true,
				columns: [
					[
						{
							id: 'ci1',
							type: 'text',
							content: {
								html: '<p>Col 1</p>',
								blockType: 'paragraph',
								fontSize: 14,
								textColor: '#000',
							},
						},
					],
					[
						{
							id: 'ci2',
							type: 'text',
							content: {
								html: '<p>Col 2</p>',
								blockType: 'paragraph',
								fontSize: 14,
								textColor: '#000',
							},
						},
					],
				],
			},
		};
		const html = renderEmailHtml([columnsBlock]);
		expect(html).toContain('Col 1');
		expect(html).toContain('Col 2');
		expect(html).toContain('width:50%');
		expect(html).toContain('owlat-col');
		expect(html).toContain('display:inline-block');
	});
});

describe('social block', () => {
	it('renders social icons with alt-text placeholders', () => {
		const socialBlock: EditorBlock = {
			id: 'social',
			type: 'social',
			content: {
				links: [
					{ platform: 'twitter', url: 'https://x.com/test', enabled: true },
					{ platform: 'facebook', url: 'https://facebook.com/test', enabled: true },
					{ platform: 'instagram', url: '', enabled: true },
				],
				iconStyle: 'filled',
				align: 'center',
				iconSize: 32,
				iconSpacing: 8,
				iconColor: '#333333',
			},
		};
		const html = renderEmailHtml([socialBlock]);
		expect(html).toContain('https://x.com/test');
		expect(html).toContain('https://facebook.com/test');
		expect(html).not.toContain('data:image/svg+xml');
		expect(html).not.toContain('instagram'); // no URL, should be filtered
	});

	it('skips block when no enabled links', () => {
		const socialBlock: EditorBlock = {
			id: 'social',
			type: 'social',
			content: {
				links: [{ platform: 'twitter', url: 'https://x.com/test', enabled: false }],
				iconStyle: 'filled',
				align: 'center',
				iconSize: 32,
				iconSpacing: 8,
				iconColor: '#333333',
			},
		};
		const html = renderEmailHtml([socialBlock]);
		expect(html).not.toContain('x.com/test');
	});
});

describe('container block', () => {
	it('renders container with nested items using table layout', () => {
		const containerBlock: EditorBlock = {
			id: 'container',
			type: 'container',
			content: {
				items: [
					{
						id: 'ct1',
						type: 'text',
						content: {
							html: '<p>Inside container</p>',
							blockType: 'paragraph',
							fontSize: 14,
							textColor: '#000',
						},
					},
				],
				maxWidth: 80,
				paddingTop: 16,
				paddingRight: 24,
				paddingBottom: 16,
				paddingLeft: 24,
				paddingLinked: false,
				marginTop: 0,
				marginRight: 0,
				marginBottom: 0,
				marginLeft: 0,
				backgroundColor: '#f0f0f0',
				borderWidth: 1,
				borderColor: '#cccccc',
				borderStyle: 'solid',
				borderRadius: 8,
			},
		};
		const html = renderEmailHtml([containerBlock]);
		expect(html).toContain('Inside container');
		expect(html).toContain('background-color:#f0f0f0');
	});

	it('skips empty containers', () => {
		const emptyContainer: EditorBlock = {
			id: 'empty',
			type: 'container',
			content: {
				items: [],
				maxWidth: 100,
				paddingTop: 16,
				paddingRight: 24,
				paddingBottom: 16,
				paddingLeft: 24,
				paddingLinked: false,
				marginTop: 0,
				marginRight: 0,
				marginBottom: 0,
				marginLeft: 0,
				borderWidth: 0,
				borderColor: '#000000',
				borderStyle: 'none',
				borderRadius: 0,
			},
		};
		const html = renderEmailHtml([emptyContainer]);
		expect(html).not.toContain('Inside container');
	});

	it('keeps separate borders on a rounded container so its border is drawn round', () => {
		const rounded = (radius: number): EditorBlock =>
			({
				id: 'outer',
				type: 'container',
				content: {
					items: [
						{
							id: 'inner',
							type: 'container',
							content: {
								items: [
									{
										id: 't',
										type: 'text',
										content: {
											html: '<p>Card</p>',
											blockType: 'paragraph',
											fontSize: 14,
											textColor: '#000',
										},
									},
								],
								borderWidth: 1,
								borderStyle: 'solid',
								borderColor: '#cccccc',
								borderRadius: radius,
							},
						},
					],
				},
			}) as EditorBlock;
		// The reset in the style block is `!important`; only an inline
		// `!important` outranks it.
		expect(renderEmailHtml([rounded(16)])).toContain(
			'border:1px solid #cccccc;border-radius:16px;border-collapse:separate!important;'
		);
		expect(renderEmailHtml([rounded(0)])).not.toContain('border-collapse:separate');
	});
});

describe('section border radius', () => {
	const bordered = (radius: number): EditorBlock =>
		({
			id: 'b',
			type: 'text',
			content: {
				html: '<p>Card</p>',
				blockType: 'paragraph',
				fontSize: 14,
				textColor: '#000',
				borderWidth: 1,
				borderStyle: 'solid',
				borderColor: '#cccccc',
				borderRadius: radius,
			},
		}) as EditorBlock;

	it('keeps separate borders on a rounded section table', () => {
		expect(renderEmailHtml([bordered(16)])).toContain(
			'border:1px solid #cccccc;border-radius:16px;border-collapse:separate!important'
		);
	});

	it('leaves a square section to the collapse reset', () => {
		expect(renderEmailHtml([bordered(0)])).not.toContain('border-collapse:separate');
	});
});

describe('accessibility', () => {
	it('sets lang="en" by default on <html>', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('lang="en"');
	});

	it('sets custom lang attribute', () => {
		const html = renderEmailHtml([textBlock], { lang: 'fr' });
		expect(html).toContain('lang="fr"');
	});

	it('keeps a region subtag in the lang attribute', () => {
		expect(renderEmailHtml([textBlock], { lang: 'pt-BR' })).toContain(' lang="pt-BR"');
	});

	it('renders lang="en" for a value that is not a language tag', () => {
		const html = renderEmailHtml([textBlock], { lang: 'de" onmouseover="x' });
		expect(html).toContain(' lang="en"');
		expect(html).not.toContain('onmouseover');
	});

	it('adds scope="col" on table headers', () => {
		const tableBlock: EditorBlock = {
			id: 'tbl',
			type: 'table',
			content: {
				headers: ['Name', 'Price'],
				rows: [['Widget', '$10']],
				headerBackgroundColor: '#f5f5f5',
				headerTextColor: '#333',
				borderColor: '#ccc',
				striped: false,
				stripeColor: '#fafafa',
				cellPadding: 8,
				textAlign: 'left',
			},
		};
		const html = renderEmailHtml([tableBlock]);
		expect(html).toContain('scope="col"');
	});

	it('adds aria-label on image link', () => {
		const linkedImage: EditorBlock = {
			id: 'img-link',
			type: 'image',
			content: {
				src: 'https://example.com/photo.jpg',
				alt: 'Product photo',
				width: 100,
				align: 'center',
				linkUrl: 'https://example.com/product',
			},
		};
		const html = renderEmailHtml([linkedImage]);
		expect(html).toContain('aria-label="Product photo"');
	});
});

describe('mobileFontSize', () => {
	const text = (id: string, extra: Partial<TextBlockContent> = {}): EditorBlock => ({
		id,
		type: 'text',
		content: {
			html: 'Words',
			blockType: 'paragraph',
			fontSize: 34,
			textColor: '#333',
			mobileFontSize: 24,
			...extra,
		},
	});
	const columns = (item: EditorBlock): EditorBlock => ({
		id: 'cols',
		type: 'columns',
		content: {
			columnCount: 1,
			ratio: 'equal',
			mobileStacking: true,
			columns: [[item as ColumnItem]],
		},
	});
	const rules = (html: string) => html.match(/[^\n{}]*\{font-size:[\d.]+px!important\}/g);

	it('puts a class on the element that carries the size, at any placement', () => {
		expect(renderBlockFragment(text('p'))).toContain('<div class="owlat-fs-24" style="font-size:');
		expect(renderBlockFragment(text('h', { blockType: 'h1' }))).toContain(
			'<h1 class="owlat-fs-24" style="font-size:34px'
		);
		expect(renderBlockFragment(columns(text('inner')))).toContain(
			'<td class="owlat-fs-24" style="padding:8px 0;font-size:34px'
		);
	});

	it('writes one rule per size, whatever the number of blocks', () => {
		const html = renderEmailHtml([
			text('a'),
			text('b', { blockType: 'h2' }),
			columns(text('c')),
			text('d', { mobileFontSize: 14.5 }),
		]);
		expect(rules(html)).toEqual([
			'.owlat-fs-24{font-size:24px!important}',
			'.owlat-fs-14_5{font-size:14.5px!important}',
		]);
	});

	it('leaves text without a mobile size, or with an impossible one, unmarked', () => {
		for (const mobileFontSize of [undefined, 0, -3]) {
			const html = renderEmailHtml([text('a', { mobileFontSize })]);
			expect(html).not.toContain('owlat-fs-');
		}
	});
});

describe('block margin', () => {
	it('sits outside the background of a root block', () => {
		const block: EditorBlock = {
			id: 'card',
			type: 'text',
			content: {
				html: 'Card',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
				backgroundColor: '#fde68a',
				paddingTop: 16,
				paddingRight: 24,
				paddingBottom: 16,
				paddingLeft: 24,
				marginTop: 4,
				marginRight: 30,
				marginBottom: 8,
				marginLeft: 30,
			},
		};
		const html = renderBlockFragment(block);
		expect(html).toMatch(
			/<td style="padding:4px 30px 8px 30px"><table [^>]*style="background-color:#fde68a"[^>]*><tr><td style="padding:16px 24px 16px 24px;/
		);
	});

	it('keeps a full-width block inside its margin', () => {
		const html = renderBlockFragment({
			id: 'wide',
			type: 'text',
			content: {
				html: 'Wide',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
				backgroundColor: '#fde68a',
				fullWidth: true,
				marginRight: 30,
				marginLeft: 30,
			},
		});
		expect(html).toContain('<td style="padding:0px 30px 0px 30px">');
		expect(html).toContain(
			'<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" class="owlat-full-width-inner">'
		);
	});

	it('leaves a block without margin in a single section table', () => {
		const block: EditorBlock = {
			id: 'plain',
			type: 'text',
			content: { html: 'Plain', blockType: 'paragraph', fontSize: 16, textColor: '#333' },
		};
		const html = renderBlockFragment(block);
		expect(html).toContain(
			'<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" data-block-id="plain"><tr><td style="padding:16px 24px 16px 24px;'
		);
	});
});

describe('full-width blocks', () => {
	// Clients that drop the head CSS have only the inline styles to go by.
	it('shrink with the window without the head CSS', () => {
		const html = renderBlockFragment({
			id: 'wide',
			type: 'text',
			content: { html: 'Wide', blockType: 'paragraph', fullWidth: true },
		} as unknown as EditorBlock);
		expect(html).toMatch(
			/<table width="600" style="width:100%;max-width:600px"[^>]* class="owlat-full-width-inner">/
		);
	});
});

describe('nested item spacing and background', () => {
	const inContainer = (item: ContainerItem): EditorBlock =>
		({
			id: 'box',
			type: 'container',
			content: {
				items: [item],
				maxWidth: 600,
				paddingTop: 0,
				paddingRight: 0,
				paddingBottom: 0,
				paddingLeft: 0,
				backgroundColor: 'transparent',
				borderRadius: 0,
			},
		}) as unknown as EditorBlock;
	const nestedText = (extra: Record<string, unknown>): ContainerItem => ({
		id: 'n1',
		type: 'text',
		content: {
			html: 'Nested',
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#333',
			...extra,
		} as TextBlockContent,
	});

	it("applies a nested text item's own padding, background, radius and border", () => {
		const html = renderBlockFragment(
			inContainer(
				nestedText({
					paddingTop: 4,
					paddingRight: 12,
					paddingBottom: 4,
					paddingLeft: 12,
					backgroundColor: '#bfdbfe',
					borderRadius: 6,
					borderWidth: 1,
					borderStyle: 'solid',
					borderColor: '#1d4ed8',
				})
			)
		);
		expect(html).toContain(
			'style="background-color:#bfdbfe;border:1px solid #1d4ed8;border-radius:6px;border-collapse:separate!important"><tr><td style="padding:4px 12px 4px 12px;font-size:16px'
		);
	});

	it("puts a nested item's margin outside its background", () => {
		const html = renderBlockFragment(
			inContainer(nestedText({ backgroundColor: '#bfdbfe', marginTop: 10, marginBottom: 10 }))
		);
		expect(html).toMatch(
			/<td style="padding:10px 0px 10px 0px"><table [^>]*style="background-color:#bfdbfe"><tr><td style="padding:8px 0;font-size:16px/
		);
	});

	it('keeps 8px 0 for the padding the editor writes into a new column item', () => {
		const html = renderBlockFragment(
			inContainer(
				nestedText({ paddingTop: 16, paddingRight: 0, paddingBottom: 16, paddingLeft: 0 })
			)
		);
		expect(html).toContain(
			'<table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td style="padding:8px 0;font-size:16px'
		);
	});

	it('applies padding and background to nested image, button and divider items', () => {
		const box = { paddingTop: 2, paddingRight: 6, paddingBottom: 2, paddingLeft: 6 };
		const html = [
			inContainer({
				id: 'img',
				type: 'image',
				content: {
					src: 'https://example.com/a.png',
					alt: 'A',
					width: 100,
					align: 'center',
					backgroundColor: '#eeeeee',
					...box,
				} as ImageBlockContent,
			}),
			inContainer({
				id: 'btn',
				type: 'button',
				content: {
					text: 'Go',
					url: 'https://example.com',
					backgroundColor: '#007bff',
					textColor: '#ffffff',
					align: 'center',
					borderRadius: 4,
					paddingX: 24,
					paddingY: 12,
					blockBackgroundColor: '#dddddd',
					...box,
				},
			}),
			inContainer({
				id: 'div',
				type: 'divider',
				content: { color: '#cccccc', thickness: 1, width: 100, style: 'solid', ...box },
			}),
		]
			.map((block) => renderBlockFragment(block))
			.join('');
		expect(html).toContain(
			'style="background-color:#eeeeee"><tr><td style="padding:2px 6px 2px 6px"><table width="100%" cellpadding="0"'
		);
		expect(html).toContain(
			'style="background-color:#dddddd"><tr><td style="padding:2px 6px 2px 6px">'
		);
		expect(html).toMatch(
			/role="presentation"><tr><td style="padding:2px 6px 2px 6px"><table width="100%" cellpadding="0" cellspacing="0" border="0" role="presentation" align="center"><tr><td style="border-top:1px solid #cccccc/
		);
	});
});

describe('dark mode overrides', () => {
	it('applies owlat-dark-bg class and --dark-bg CSS var', () => {
		const darkBgBlock: EditorBlock = {
			id: 'dark-bg',
			type: 'text',
			content: {
				html: '<p>Dark BG</p>',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
				darkBackgroundColor: '#1e1e1e',
			},
		};
		const html = renderEmailHtml([darkBgBlock]);
		expect(html).toContain('owlat-dark-bg');
		expect(html).toContain('--dark-bg:#1e1e1e');
	});

	it('applies owlat-dark-text class and --dark-text CSS var', () => {
		const darkTextBlock: EditorBlock = {
			id: 'dark-text',
			type: 'text',
			content: {
				html: '<p>Dark Text</p>',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
				darkTextColor: '#f0f0f0',
			},
		};
		const html = renderEmailHtml([darkTextBlock]);
		expect(html).toContain('owlat-dark-text');
		expect(html).toContain('--dark-text:#f0f0f0');
	});

	interface CssRule {
		/** The enclosing at-rule preludes, outermost first. */
		at: string[];
		selectors: string[];
		declarations: string;
	}
	/** `:is(p,td):not(…)` as the `p:not(…)` and `td:not(…)` it stands for. */
	const expandTagList = (selector: string): string[] => {
		const list = /:(?:is|-webkit-any)\(([a-z0-9,]+)\)/.exec(selector);
		if (!list) return [selector];
		return list[1]!.split(',').map((tag) => selector.replace(list[0], tag));
	};
	/** The style rules of the email's `<style>` elements, with their at-rules. */
	const styleRules = (html: string): CssRule[] => {
		const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
		const rules: CssRule[] = [];
		const at: string[] = [];
		let prelude = '';
		for (let i = 0; i < css.length; i++) {
			const ch = css[i];
			if (ch === '{') {
				const head = prelude.trim();
				prelude = '';
				if (head.startsWith('@')) {
					at.push(head);
					continue;
				}
				const end = css.indexOf('}', i);
				rules.push({
					at: [...at],
					selectors: head.split(/,(?![^(]*\))/).flatMap((s) => expandTagList(s.trim())),
					declarations: css.slice(i + 1, end).trim(),
				});
				i = end;
			} else if (ch === '}') {
				at.pop();
				prelude = '';
			} else {
				prelude += ch;
			}
		}
		return rules;
	};
	const DARK = '@media (prefers-color-scheme:dark)';
	const NO_WHERE = '@supports not (selector(:where(a)))';
	/** Selectors of the rules that set `declarations` directly inside `at`. */
	const selectorsSetting = (html: string, declarations: string, at: string[] = [DARK]) =>
		styleRules(html)
			.filter((r) => r.declarations === declarations && r.at.join('|') === at.join('|'))
			.flatMap((r) => r.selectors);
	const TEXT_TAGS = ['p', 'span', 'div', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
	const darkText = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		type: 'text' as const,
		content: {
			html: `<p>${id}</p>`,
			blockType: 'paragraph' as const,
			fontSize: 16,
			textColor: '#272727',
			...extra,
		},
	});
	const columns = (extra: Record<string, unknown>): EditorBlock =>
		({
			id: 'cols',
			type: 'columns',
			content: {
				columnCount: 2,
				ratio: 'equal',
				mobileStacking: true,
				columns: [[darkText('left')], [darkText('right')]],
				...extra,
			},
		}) as EditorBlock;

	it('marks each surface that paints its own background and has no dark colours', () => {
		const nested = renderEmailHtml([
			{
				id: 'root',
				type: 'container',
				content: {
					maxWidth: 100,
					items: [
						{
							id: 'nested',
							type: 'container',
							content: { maxWidth: 100, backgroundColor: '#D0E2E2', items: [darkText('inner')] },
						},
						darkText('item', { backgroundColor: '#BFDBFE' }),
					],
				},
			} as EditorBlock,
		]);
		expect(nested).toMatch(/class="owlat-own-bg" style="[^"]*background-color:#D0E2E2;/);
		expect(nested).toMatch(/class="owlat-own-bg" style="[^"]*background-color:#BFDBFE"/);

		const cols = renderEmailHtml([columns({ columnStyles: [{ backgroundColor: '#FDE68A' }, {}] })]);
		expect(cols.match(/<div class="owlat-col" style="/g)).toHaveLength(2);
		expect(cols.match(/<div class="owlat-own-bg" style="background-color:#FDE68A/g)).toHaveLength(
			1
		);
		const reversed = renderEmailHtml([
			columns({ mobileStackOrder: 'reverse', columnStyles: [{ backgroundColor: '#FDE68A' }, {}] }),
		]);
		expect(reversed.match(/<div class="owlat-col" style="/g)).toHaveLength(2);
		expect(
			reversed.match(/<div class="owlat-own-bg" style="background-color:#FDE68A/g)
		).toHaveLength(1);
		const clear = renderEmailHtml([
			columns({ columnStyles: [{ backgroundColor: 'transparent' }] }),
		]);
		expect(clear).not.toMatch(/class="[^"]*owlat-own-bg/);

		// A root block with a dark colour is restyled in dark mode instead.
		const own = renderEmailHtml([darkText('own', { backgroundColor: '#FDE68A' })]);
		expect(own).toMatch(/background-color:#FDE68A"[^>]* class="owlat-own-bg"/);
		for (const dark of [{ darkBackgroundColor: '#1e1e1e' }, { darkTextColor: '#f0f0f0' }]) {
			const html = renderEmailHtml([darkText('dark', { backgroundColor: '#FDE68A', ...dark })]);
			expect(html).not.toMatch(/class="[^"]*owlat-own-bg/);
		}
		expect(renderEmailHtml([darkText('plain')])).not.toMatch(/class="[^"]*owlat-own-bg/);
	});

	it('forces the dark text colour only outside surfaces and highlights with their own background', () => {
		const html = renderEmailHtml([darkText('plain')]);
		const forced = selectorsSetting(html, 'color:#e4e4e7!important');
		expect(forced.map((s) => s.match(/^[a-z0-9]+/)?.[0])).toEqual(TEXT_TAGS);
		const highlight = 'span[style*="background"]:not([style*="transparent"])';
		for (const selector of forced) {
			// `:where()` keeps the specificity of a bare tag, so an author's
			// `customCss` dark rule such as `.special p{…!important}` still wins.
			expect(selector).toMatch(/^[a-z0-9]+:where\(.*\)$/);
			expect(selector).toContain(':not(.owlat-own-bg):not(.owlat-own-bg *)');
			expect(selector).toContain(`:not(${highlight}):not(${highlight} *)`);
		}
		// Text without a colour of its own on such a surface gets the body text
		// colour instead of inheriting the forced light colour. A highlight on
		// such a surface is left out, so it inherits the colour of the text
		// around it.
		expect(selectorsSetting(html, 'color:#333333')).toEqual([
			'.owlat-own-bg',
			`${highlight}:not(.owlat-own-bg *)`,
		]);
	});

	it('marks a hero that paints an image, a gradient or an overlay', () => {
		const hero = (content: Record<string, unknown>) =>
			renderEmailHtml([
				{
					id: 'hero',
					type: 'hero',
					content: { height: 300, items: [], ...content },
				} as unknown as EditorBlock,
			]);
		const image = { backgroundImage: 'https://example.com/hero.png' };
		expect(hero(image)).toMatch(/<table [^>]*class="owlat-own-bg"/);
		expect(hero({ overlayColor: '#FDE68A' })).toMatch(/<table [^>]*class="owlat-own-bg"/);
		expect(hero({})).not.toMatch(/class="[^"]*owlat-own-bg/);
		expect(hero({ ...image, darkTextColor: '#f0f0f0' })).not.toMatch(/class="[^"]*owlat-own-bg/);
	});

	it('gives darkTextColor to the elements inside the block', () => {
		const html = renderEmailHtml([darkText('dark', { darkTextColor: '#FFE98A' })]);
		const blockText = selectorsSetting(html, 'color:var(--dark-text)!important');
		expect(blockText).toEqual([
			'.owlat-dark-text',
			...TEXT_TAGS.map((tag) =>
				expect.stringMatching(new RegExp(`^\\.owlat-dark-text ${tag}:where\\(`))
			),
		]);
		const ogsc = selectorsSetting(html, 'color:var(--dark-text)!important', []);
		expect(ogsc).toEqual([
			'[data-ogsc] .owlat-dark-text',
			...TEXT_TAGS.map((tag) => `[data-ogsc] .owlat-dark-text ${tag}`),
		]);

		const wide = renderEmailHtml([
			darkText('wide', {
				fullWidth: true,
				darkTextColor: '#FFE98A',
				darkBackgroundColor: '#1e1e1e',
			}),
		]);
		expect(wide).toMatch(
			/style="[^"]*--dark-bg:#1e1e1e;--dark-text:#FFE98A;"[^>]* class="owlat-dark-bg owlat-dark-bg-1e1e1e owlat-dark-text owlat-dark-text-ffe98a"/
		);
	});

	it('leaves button labels out of the dark link colour', () => {
		const html = renderEmailHtml([buttonBlock]);
		expect(html).toMatch(/<a [^>]*class="owlat-button" style="[^"]*color:#ffffff/);
		expect(selectorsSetting(html, 'color:#93c5fd!important')).toEqual([
			expect.stringMatching(
				/^a:where\(:not\(\.owlat-button\):not\(\.owlat-own-bg\):not\(\.owlat-own-bg \*\)/
			),
		]);
	});

	it('gives an accordion cell its block’s dark background, or lets it keep its own colours', () => {
		const accordion = (extra: Record<string, unknown> = {}) =>
			renderEmailHtml([
				{
					id: 'acc',
					type: 'accordion',
					content: {
						sections: [{ id: 's', title: 'Question', items: [darkText('answer')] }],
						...extra,
					},
				} as unknown as EditorBlock,
			]);
		const cells = (html: string) => ({
			header: /<td([^>]*)style="background-color:#f5f5f5/.exec(html)![1],
			content: /<td([^>]*)style="background-color:#ffffff/.exec(html)![1],
		});
		const own = ' class="owlat-own-bg" ';
		expect(cells(accordion())).toEqual({ header: own, content: own });
		expect(cells(accordion({ darkTextColor: '#1e3a8a' }))).toEqual({ header: own, content: ' ' });
		expect(cells(accordion({ darkBackgroundColor: '#1E293B' }))).toEqual({
			header: own,
			content: ' class="owlat-dark-bg owlat-dark-bg-1e293b" ',
		});
		const clear = { headerBackgroundColor: 'transparent', contentBackgroundColor: 'transparent' };
		expect(accordion(clear)).not.toMatch(/class="[^"]*owlat-own-bg/);
	});

	it('keeps the label inside a progress bar white, unless its block has a dark text colour', () => {
		const bar = (content: object) =>
			renderEmailHtml([
				{
					id: 'bar',
					type: 'progressBar',
					content: { value: 50, showLabel: true, labelPosition: 'inside', ...content },
				} as EditorBlock,
			]);
		expect(bar({})).toMatch(/class="owlat-own-bg"[^>]*><span/);
		expect(bar({ darkTextColor: '#fde68a' })).not.toMatch(/class="[^"]*owlat-own-bg/);
	});

	it('lets coloured elements in text and raw HTML keep their colours', () => {
		const attributes = (tag: string, options?: RenderOptions, content: object = {}) => {
			const html = `${tag}x</p>`;
			const [text, raw] = (['text', 'rawHtml'] as const).map((type) => {
				const block = { id: type, type, content: { html, ...content } } as EditorBlock;
				return /<p([^>]*)>x/.exec(renderEmailHtml([block], options))![1]!;
			});
			expect(/class="([^"]*)"/.exec(raw!)?.[1]).toBe(/class="([^"]*)"/.exec(text!)?.[1]);
			return /class="([^"]*)"/.exec(raw!)?.[1];
		};
		const own = 'owlat-own-bg';
		expect(attributes('<p style="background-color:#fef3c7">')).toBe(own);
		expect(attributes('<p class="note" style="background:#fff">')).toBe(`${own} note`);
		for (const value of [
			'#ffffff !important',
			'#ffffff none repeat scroll 0 0',
			'url(https://example.com/red.png) no-repeat rgb(255, 255, 255)',
			'linear-gradient(90deg, #ffffff, #000000)',
		]) {
			expect(attributes(`<p style="background:${value}">`), value).toBe(own);
		}
		const picture = 'background:url(https://example.com/red.png)';
		expect(attributes(`<p style="${picture}">`)).toBeUndefined();
		expect(attributes(`<p style="${picture};color:#ffffff">`)).toBe(own);
		// Light text is the readable default on a dark surface.
		expect(attributes('<p style="background:#1e3a8a">')).toBe(`${own} owlat-own-dark`);
		expect(attributes('<p style="background:#1e3a8a;color:#fde68a">')).toBe(own);

		for (const value of ['transparent', 'none', 'rgba(0,0,0,0.05)']) {
			expect(attributes(`<p style="background:${value}">`)).toBeUndefined();
		}
		expect(attributes('<p style="color:#333333">')).toBeUndefined();
		// The author's own dark colours were chosen for that background.
		const light = '<p style="background-color:#fef3c7">';
		expect(attributes(light, {}, { darkTextColor: '#111111' })).toBeUndefined();
		const customCss = '@media (prefers-color-scheme:dark){p{background:#222!important}}';
		expect(attributes(light, { customCss })).toBeUndefined();
	});

	it('names the links that take the dark link colour in Outlook.com', () => {
		const link = (label: string, style = '') =>
			`<a href="https://example.com"${style && ` style="${style}"`}>${label}</a>`;
		const html = renderEmailHtml([
			buttonBlock,
			{
				id: 'raw',
				type: 'rawHtml',
				content: {
					html:
						`<table><tr><td>${link('plain')}</td><td bgcolor="#dc2626"><table><tr><td>` +
						`${link('nested', 'color:#ffffff')}</td></tr></table>${link('after')}</td></tr></table>` +
						`${link('filled', 'background:#dc2626;color:#ffffff')}` +
						`<span style="background-color:#ffff00">${link('highlighted')}</span>` +
						`<a class="author" href="https://example.com">classed</a>`,
				},
			} as EditorBlock,
			{
				id: 'menu',
				type: 'menu',
				content: { align: 'left', items: [{ label: 'menu', url: 'https://example.com' }] },
			} as EditorBlock,
		]);
		expect(selectorsSetting(html, 'color:#93c5fd!important', [])).toEqual([
			'[data-ogsc] .owlat-link',
		]);
		const named = [...html.matchAll(/<a [^>]*class="([^"]*)"[^>]*>([^<]*)/g)]
			.filter(([, classes]) => classes!.split(' ').includes('owlat-link'))
			.map(([, , label]) => label);
		expect(named).toEqual(['plain', 'classed', 'menu']);
	});

	it('repeats the dark text rules with bare :not() for engines without :where()', () => {
		const html = renderEmailHtml([darkText('plain')]);
		const fallback = styleRules(html).filter((r) => r.at.join('|') === `${DARK}|${NO_WHERE}`);
		const selectors = fallback.flatMap((r) => r.selectors);
		expect(selectors).toContain(
			'p:not(.owlat-own-bg):not(.owlat-own-bg *):not(span[style*="background"]:not([style*="transparent"])):not(span[style*="background"]:not([style*="transparent"]) *)'
		);
		expect(selectors).toContainEqual(expect.stringMatching(/^a:not\(\.owlat-button\):not\(/));
		expect(selectors).toContainEqual(expect.stringMatching(/^\.owlat-dark-text h1:not\(/));
		for (const selector of selectors) expect(selector).not.toContain(':where(');
	});
});

describe('buttonWidth', () => {
	it('applies px buttonWidth on CSS and table', () => {
		const btnBlock: EditorBlock = {
			id: 'btn-w',
			type: 'button',
			content: {
				text: 'Wide Button',
				url: 'https://example.com',
				backgroundColor: '#007bff',
				textColor: '#fff',
				align: 'center',
				borderRadius: 4,
				paddingX: 24,
				paddingY: 12,
				buttonWidth: '200px',
			},
		};
		const html = renderEmailHtml([btnBlock]);
		expect(html).toContain('width:200px');
		expect(html).toContain('width="200px"');
	});

	it('applies px buttonWidth on VML v:roundrect', () => {
		const btnBlock: EditorBlock = {
			id: 'btn-vml',
			type: 'button',
			content: {
				text: 'VML Button',
				url: 'https://example.com',
				backgroundColor: '#007bff',
				textColor: '#fff',
				align: 'center',
				borderRadius: 4,
				paddingX: 24,
				paddingY: 12,
				buttonWidth: '200px',
			},
		};
		const html = renderEmailHtml([btnBlock]);
		expect(html).toContain('v:roundrect');
		expect(html).toContain('style="width:248px;height:43px;v-text-anchor:middle"');
	});

	it('applies % buttonWidth on the table and in pixels for Outlook', () => {
		const btnBlock: EditorBlock = {
			id: 'btn-pct',
			type: 'button',
			content: {
				text: 'Percent Button',
				url: 'https://example.com',
				backgroundColor: '#007bff',
				textColor: '#fff',
				align: 'center',
				borderRadius: 4,
				paddingX: 24,
				paddingY: 12,
				buttonWidth: '50%',
			},
		};
		const html = renderEmailHtml([btnBlock]);
		// The table has the width. On the padded link it would pass the cell.
		expect(html).toMatch(/<table[^>]* width="50%"[^>]*><tr><td/);
		const link = /class="owlat-button" style="([^"]*)"/.exec(html)![1]!;
		expect(link).toContain('display:block;');
		expect(link).not.toMatch(/(?:^|;)width:/);
		expect(html).toMatch(/<v:roundrect[^>]* style="width:\d+px;height:43px/);
	});
});

describe('link transform', () => {
	const transform = (url: string, ctx: { blockType: string; blockId: string }) =>
		`${url}?utm_source=email&block=${ctx.blockType}`;

	it('rewrites button URLs', () => {
		const html = renderEmailHtml([buttonBlock], { linkTransform: transform });
		// URL is HTML-escaped in href attributes (& becomes &amp;)
		expect(html).toContain('https://example.com?utm_source=email&amp;block=button');
	});

	it('rewrites image link URLs', () => {
		const linkedImage: EditorBlock = {
			id: 'img-lt',
			type: 'image',
			content: {
				src: 'https://example.com/img.jpg',
				alt: 'Photo',
				width: 100,
				align: 'center',
				linkUrl: 'https://example.com/product',
			},
		};
		const html = renderEmailHtml([linkedImage], { linkTransform: transform });
		expect(html).toContain('https://example.com/product?utm_source=email&amp;block=image');
	});

	it('rewrites text inline links', () => {
		const linkTextBlock: EditorBlock = {
			id: 'txt-lt',
			type: 'text',
			content: {
				html: '<p><a href="https://example.com/page">Click here</a></p>',
				blockType: 'paragraph',
				fontSize: 16,
				textColor: '#333',
			},
		};
		const html = renderEmailHtml([linkTextBlock], { linkTransform: transform });
		expect(html).toContain('https://example.com/page?utm_source=email&amp;block=text');
	});

	it('rewrites social link URLs', () => {
		const socialBlock: EditorBlock = {
			id: 'soc-lt',
			type: 'social',
			content: {
				links: [{ platform: 'twitter', url: 'https://x.com/test', enabled: true }],
				iconStyle: 'filled',
				align: 'center',
				iconSize: 32,
				iconSpacing: 8,
				iconColor: '#333',
			},
		};
		const html = renderEmailHtml([socialBlock], { linkTransform: transform });
		expect(html).toContain('https://x.com/test?utm_source=email&amp;block=social');
	});

	it('rewrites menu link URLs', () => {
		const menuBlock: EditorBlock = {
			id: 'menu-lt',
			type: 'menu',
			content: {
				items: [{ label: 'Home', url: 'https://example.com' }],
				align: 'center',
			},
		};
		const html = renderEmailHtml([menuBlock], { linkTransform: transform });
		expect(html).toContain('https://example.com?utm_source=email&amp;block=menu');
	});

	it('rewrites video URLs', () => {
		const videoBlock: EditorBlock = {
			id: 'vid-lt',
			type: 'video',
			content: {
				thumbnailUrl: 'https://example.com/thumb.jpg',
				videoUrl: 'https://youtube.com/watch?v=123',
				alt: 'Video',
				width: 100,
				align: 'center',
			},
		};
		const html = renderEmailHtml([videoBlock], { linkTransform: transform });
		// `&` is escaped to `&amp;` in HTML attribute values (matches menu test above).
		// Pre-XSS-fix this URL was interpolated raw — the fix now escapes attributes.
		expect(html).toContain('https://youtube.com/watch?v=123?utm_source=email&amp;block=video');
	});
});

describe('single-open accordions', () => {
	const accordion = (id: string, sectionPrefix: string): EditorBlock => ({
		id,
		type: 'accordion',
		content: {
			allowMultiple: false,
			sections: [1, 2].map((n) => ({
				id: `${sectionPrefix}-${n}`,
				title: `Section ${n}`,
				items: [
					{
						id: `${sectionPrefix}-t${n}`,
						type: 'text',
						content: {
							html: `<p>Body ${n}</p>`,
							blockType: 'paragraph',
							fontSize: 14,
							textColor: '#000',
						},
					},
				],
			})),
		},
	});

	it('gives each accordion in one email its own radio group', () => {
		const html = renderEmailHtml([accordion('acc-a', 'a'), accordion('acc-b', 'b')]);
		const radios = [...html.matchAll(/<input type="radio" name="([^"]*)" id="([^"]*)"/g)].map(
			(m) => ({
				name: m[1],
				id: m[2],
			})
		);
		expect(radios).toEqual([
			{ name: 'owlat-accordion-acc-a', id: 'owlat-acc-a-1' },
			{ name: 'owlat-accordion-acc-a', id: 'owlat-acc-a-2' },
			{ name: 'owlat-accordion-acc-b', id: 'owlat-acc-b-1' },
			{ name: 'owlat-accordion-acc-b', id: 'owlat-acc-b-2' },
		]);
	});

	it('escapes the Block id inside the group name', () => {
		const html = renderEmailHtml([accordion('acc"x', 'a')]);
		expect(html).toContain('name="owlat-accordion-acc&quot;x"');
		expect(html).not.toContain('name="owlat-accordion-acc"x"');
	});
});

describe('render warnings', () => {
	it('collects accordion warning via onWarning callback', () => {
		const warnings: string[] = [];
		const accordionBlock: EditorBlock = {
			id: 'acc-w',
			type: 'accordion',
			content: {
				sections: [
					{
						id: 's1',
						title: 'Test',
						items: [
							{
								id: 't1',
								type: 'text',
								content: {
									html: '<p>Hi</p>',
									blockType: 'paragraph',
									fontSize: 14,
									textColor: '#000',
								},
							},
						],
					},
				],
			},
		};
		renderEmailHtml([accordionBlock], { onWarning: (w) => warnings.push(w) });
		expect(warnings.some((w) => w.includes('Accordion'))).toBe(true);
	});

	it('has nothing to warn about for a video, which looks the same in every client', () => {
		const warnings: string[] = [];
		const videoBlock: EditorBlock = {
			id: 'vid-w',
			type: 'video',
			content: {
				thumbnailUrl: 'https://example.com/thumb.jpg',
				videoUrl: 'https://youtube.com/watch?v=123',
				alt: 'Video',
				width: 100,
				align: 'center',
			},
		};
		renderEmailHtml([videoBlock], { onWarning: (w) => warnings.push(w) });
		expect(warnings).toEqual([]);
	});

	it('collects hamburger menu warning via onWarning callback', () => {
		const warnings: string[] = [];
		const menuBlock: EditorBlock = {
			id: 'menu-w',
			type: 'menu',
			content: {
				items: [{ label: 'Home', url: 'https://example.com' }],
				align: 'center',
				hamburgerOnMobile: true,
			},
		};
		renderEmailHtml([menuBlock], { onWarning: (w) => warnings.push(w) });
		expect(warnings.some((w) => w.includes('hamburgerOnMobile'))).toBe(true);
	});
});

describe('dark mode image swap', () => {
	it('renders two img tags with light and dark classes', () => {
		const darkImgBlock: EditorBlock = {
			id: 'dark-img',
			type: 'image',
			content: {
				src: 'https://example.com/light.jpg',
				alt: 'Logo',
				width: 100,
				align: 'center',
				darkSrc: 'https://example.com/dark.jpg',
			},
		};
		const html = renderEmailHtml([darkImgBlock]);
		expect(html).toContain('owlat-light-img');
		expect(html).toContain('owlat-dark-img');
		expect(html).toContain('src="https://example.com/light.jpg"');
		expect(html).toContain('src="https://example.com/dark.jpg"');
	});

	it('dark image has inline display:none', () => {
		const darkImgBlock: EditorBlock = {
			id: 'dark-img2',
			type: 'image',
			content: {
				src: 'https://example.com/light.jpg',
				alt: 'Logo',
				width: 100,
				align: 'center',
				darkSrc: 'https://example.com/dark.jpg',
			},
		};
		const html = renderEmailHtml([darkImgBlock]);
		// The dark img should have display:none in its inline style
		const darkImgMatch = html.match(/<img[^>]*owlat-dark-img[^>]*>/);
		expect(darkImgMatch).toBeTruthy();
		expect(darkImgMatch![0]).toContain('display:none');
	});

	it('style block has dark mode toggle rules', () => {
		const html = renderEmailHtml([textBlock]);
		expect(html).toContain('.owlat-light-img{display:block}');
		expect(html).toContain('.owlat-dark-img{display:none}');
		expect(html).toContain('prefers-color-scheme:dark');
		expect(html).toContain('.owlat-light-img{display:none!important}');
		expect(html).toContain('.owlat-dark-img{display:block!important}');
	});
});

describe('minification improvements', () => {
	it('preserves MSO conditional comments', () => {
		const html = renderEmailHtml([buttonBlock], { minify: true });
		expect(html).toContain('<!--[if mso]>');
		expect(html).toContain('<![endif]-->');
	});

	it('strips regular HTML comments', () => {
		const _normal = renderEmailHtml([textBlock]);
		const minified = renderEmailHtml([textBlock], { minify: true });
		// The minified output should not contain plain comments (if any exist)
		// Regular comments match <!--...-->  but NOT <!--[if or <![endif]
		const plainComments = minified.match(/<!--(?!\[if)(?!<!\[endif\])[\s\S]*?-->/g);
		expect(plainComments).toBeNull();
	});

	it('removes trailing semicolons in style attributes', () => {
		const minified = renderEmailHtml([textBlock], { minify: true });
		// After minification, style="...;" should become style="..."
		expect(minified).not.toMatch(/;"/);
	});
});

describe('column background images', () => {
	it('renders background-image and background-size on column with backgroundImage', () => {
		const colBlock: EditorBlock = {
			id: 'cols-bg',
			type: 'columns',
			content: {
				columnCount: 2 as const,
				ratio: 'equal',
				mobileStacking: true,
				columns: [
					[
						{
							id: 'c1',
							type: 'text',
							content: {
								html: '<p>Col 1</p>',
								blockType: 'paragraph',
								fontSize: 14,
								textColor: '#000',
							},
						},
					],
					[
						{
							id: 'c2',
							type: 'text',
							content: {
								html: '<p>Col 2</p>',
								blockType: 'paragraph',
								fontSize: 14,
								textColor: '#000',
							},
						},
					],
				],
				columnStyles: [{ backgroundImage: 'https://example.com/bg.jpg' }, {}],
			},
		};
		const html = renderEmailHtml([colBlock]);
		expect(html).toContain("background-image:url('https://example.com/bg.jpg')");
		expect(html).toContain('background-size:cover');
	});
});

describe('assetBaseUrl', () => {
	const socialBlock: EditorBlock = {
		id: 's1',
		type: 'social',
		content: {
			links: [{ platform: 'facebook', url: 'https://example.com', enabled: true }],
			iconStyle: 'filled',
			align: 'center',
			iconSize: 32,
			iconSpacing: 8,
			iconColor: '#000000',
		},
	};

	it('keeps the default icons site-relative without one', () => {
		expect(renderEmailHtml([socialBlock])).toContain('src="/social-icons/badge/facebook.png"');
	});

	it('prefixes the default icons with the origin, without a doubled slash', () => {
		const html = renderEmailHtml([socialBlock], { assetBaseUrl: 'https://app.owlat.example/' });
		expect(html).toContain('src="https://app.owlat.example/social-icons/badge/facebook.png"');
	});

	it('drops a query or fragment from the base', () => {
		const html = renderEmailHtml([socialBlock], {
			assetBaseUrl: 'https://app.owlat.example/?x=1#top',
		});
		expect(html).toContain('src="https://app.owlat.example/social-icons/badge/facebook.png"');
	});

	it('ignores a value that is not an absolute http(s) URL', () => {
		for (const assetBaseUrl of ['javascript:alert(1)', 'app.owlat.example', ' ']) {
			expect(renderEmailHtml([socialBlock], { assetBaseUrl })).toContain(
				'src="/social-icons/badge/facebook.png"'
			);
		}
	});
});
