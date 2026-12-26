import { describe, it, expect } from 'vitest';
import { renderBlockFragment, renderEmailHtml } from '../../../renderer';
import { renderPlainText } from '../../../plaintext';
import { validateBlocks } from '../../../validator';
import { getColumnWidths } from '@owlat/shared';
import { DEFAULT_BLOCK_PADDING } from '@owlat/shared/emailDefaults';
import type { EditorBlock, ColumnsBlockContent, TextBlockContent } from '@owlat/shared';

describe('Enhanced Columns Block', () => {
	const makeColumnsBlock = (content: Partial<ColumnsBlockContent>): EditorBlock => ({
		id: 'cols-1',
		type: 'columns',
		content: {
			columnCount: 2,
			ratio: 'equal',
			mobileStacking: true,
			// The row is as wide as the email, so the widths below are shares of 600.
			paddingLeft: 0,
			paddingRight: 0,
			columns: [
				[
					{
						id: 'col-item-1',
						type: 'text',
						content: {
							html: '<p>Left column</p>',
							blockType: 'paragraph',
							fontSize: 16,
							textColor: '#333',
						} as TextBlockContent,
					},
				],
				[
					{
						id: 'col-item-2',
						type: 'text',
						content: {
							html: '<p>Right column</p>',
							blockType: 'paragraph',
							fontSize: 16,
							textColor: '#333',
						} as TextBlockContent,
					},
				],
			],
			...content,
		} as ColumnsBlockContent,
	});

	it('should respect per-column stackOnMobile override', () => {
		const html = renderEmailHtml(
			[
				makeColumnsBlock({
					columnStyles: [{ stackOnMobile: false }, { stackOnMobile: true }],
				}),
			],
			{ inlineCss: false }
		);
		// First column should NOT have owlat-col class (non-stacking)
		// Second column should have owlat-col class (stacking)
		const matches = html.match(/class="owlat-col"/g) || [];
		expect(matches.length).toBe(1); // Only second column stacks
	});

	it('puts non-stacking columns in a full-width table row so they keep their widths', () => {
		const html = renderEmailHtml([makeColumnsBlock({ mobileStacking: false })], {
			inlineCss: false,
		});
		expect(html).toContain(
			'style="display:table;width:100%;border-collapse:separate;font-size:0;line-height:0;"'
		);
	});

	it('lets a column that opts into stacking leave a non-stacking row on mobile', () => {
		const html = renderEmailHtml(
			[
				makeColumnsBlock({
					mobileStacking: false,
					columnStyles: [{}, { stackOnMobile: true }],
				}),
			],
			{ inlineCss: false }
		);
		expect(html).toMatch(/<div class="owlat-cols-row" style="[^"]*display:table;/);
		expect(html).toContain('.owlat-cols-row{display:block!important}');
	});

	it('leaves the stacking row a plain block', () => {
		const html = renderEmailHtml([makeColumnsBlock({ mobileStacking: true })], {
			inlineCss: false,
		});
		expect(html).not.toContain('display:table;');
	});

	const textItem = (id: string, text: string) => ({
		id,
		type: 'text' as const,
		content: {
			html: `<p>${text}</p>`,
			blockType: 'paragraph',
			fontSize: 16,
			textColor: '#333',
		} as TextBlockContent,
	});

	const fiveColumns = (content: Partial<ColumnsBlockContent> = {}) =>
		makeColumnsBlock({
			columnCount: 5,
			columns: [1, 2, 3, 4, 5].map((n) => [textItem(`star-${n}`, `Star ${n}`)]),
			...content,
		});

	/** The Outlook cell widths, in document order. */
	const msoWidths = (html: string) =>
		[...html.matchAll(/<!--\[if mso\]><td width="(\d+)"/g)].map((m) => Number(m[1]));
	/** The width of each column div in a full row, in document order: its share and its pixels. */
	const columnCss = (html: string) =>
		[
			...html.matchAll(
				/display:(?:inline-block;.*?min-|table-cell;)width:([\d.]+%);max-width:(\d+)px/g
			),
		].map((m) => `${m[1]} ${m[2]}px`);

	describe('custom widths', () => {
		it('renders a 15/85 row at those widths, with Outlook cells in pixels', () => {
			const html = renderEmailHtml([makeColumnsBlock({ columnWidths: [15, 85] })], {
				inlineCss: false,
			});
			expect(columnCss(html)).toEqual(['15% 89px', '85% 509px']);
			expect(msoWidths(html)).toEqual([90, 510]);
		});

		it('renders a 40/60 row without stacking as table cells at those widths', () => {
			const html = renderEmailHtml(
				[makeColumnsBlock({ columnWidths: [40, 60], mobileStacking: false })],
				{ inlineCss: false }
			);
			expect(html).toContain('display:table-cell;width:40%;max-width:240px');
			expect(html).toContain('display:table-cell;width:60%;max-width:360px');
			expect(msoWidths(html)).toEqual([240, 360]);
		});

		it('custom widths win over the ratio preset', () => {
			const html = renderEmailHtml(
				[makeColumnsBlock({ ratio: 'left-wide', columnWidths: [40, 60] })],
				{ inlineCss: false }
			);
			expect(msoWidths(html)).toEqual([240, 360]);
		});

		it('falls back to the ratio preset when the custom widths do not fill the row', () => {
			const html = renderEmailHtml(
				[makeColumnsBlock({ ratio: 'left-wide', columnWidths: [40, 50] })],
				{ inlineCss: false }
			);
			expect(columnCss(html)).toEqual(['67% 401px', '33% 197px']);
		});

		it('renders a row without custom widths exactly as before', () => {
			const html = renderEmailHtml([makeColumnsBlock({ ratio: 'left-wide' })], {
				inlineCss: false,
			});
			expect(columnCss(html)).toEqual(['67% 401px', '33% 197px']);
			expect(msoWidths(html)).toEqual([402, 198]);
		});
	});

	describe('five columns', () => {
		it('renders five equal columns of 120px at the 600px email width', () => {
			const html = renderEmailHtml([fiveColumns()], { inlineCss: false });
			expect(columnCss(html)).toEqual(Array(5).fill('20% 119px'));
			expect(msoWidths(html)).toEqual([120, 120, 120, 120, 120]);
			for (const n of [1, 2, 3, 4, 5]) expect(html).toContain(`Star ${n}`);
		});

		it('stacks all five columns on mobile, or keeps them in one row', () => {
			const stacked = renderEmailHtml([fiveColumns()], { inlineCss: false });
			expect(stacked.match(/class="owlat-col"/g)).toHaveLength(5);
			const row = renderEmailHtml([fiveColumns({ mobileStacking: false })], {
				inlineCss: false,
			});
			expect(row.match(/display:table-cell/g)).toHaveLength(5);
			expect(row).not.toContain('class="owlat-col"');
		});

		it('includes the fifth column in the plain text output', () => {
			expect(renderPlainText([fiveColumns()])).toContain('Star 5');
		});
	});

	/** What Word reads: conditional comments resolved for Outlook on Windows. */
	const forWord = (html: string) =>
		html
			.replace(/<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g, '')
			.replace(/<!--\[if [^\]]*mso[^\]]*\]>([\s\S]*?)<!\[endif\]-->/g, '$1');
	/** What every other client reads. */
	const forBrowser = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');

	interface Tag {
		name: string;
		attrs: string;
		parent: string;
	}
	/** Every opening tag with its parent; throws when a tag closes out of order. */
	const walkTags = (html: string): Tag[] => {
		const open: string[] = [];
		const tags: Tag[] = [];
		for (const [, slash, name, attrs] of html.matchAll(/<(\/?)([a-z][a-z0-9:]*)([^>]*)>/g)) {
			if (slash) {
				const closed = open.pop();
				if (closed !== name) throw new Error(`</${name}> closes <${closed}>`);
			} else {
				tags.push({ name: name!, attrs: attrs!, parent: open.at(-1) ?? '' });
				if (!attrs!.endsWith('/') && !['br', 'img', 'meta'].includes(name!)) open.push(name!);
			}
		}
		if (open.length > 0) throw new Error(`unclosed <${open.join('><')}>`);
		return tags;
	};

	const LABELS = ['A', 'B', 'C', 'D', 'E'];
	const row = (count: number, content: Partial<ColumnsBlockContent> = {}) =>
		makeColumnsBlock({
			columnCount: count as ColumnsBlockContent['columnCount'],
			columns: LABELS.slice(0, count).map((label) => [textItem(label, `Column ${label}`)]),
			...content,
		});
	const render = (block: EditorBlock, options: Parameters<typeof renderEmailHtml>[1] = {}) =>
		renderEmailHtml([block], { inlineCss: false, ...options });
	const fragment = (block: EditorBlock, options: Parameters<typeof renderBlockFragment>[1] = {}) =>
		renderBlockFragment(block, options);
	/** Column labels in source order, which is the order they stack in. */
	const sourceOrder = (html: string) =>
		[...html.matchAll(/Column ([A-E])/g)].map((m) => m[1]).join('');
	const mirror = (order: string) => [...order].reverse().join('');
	/** Column labels left to right for a reader in a document of `documentDirection`. */
	const browserOrder = (html: string, documentDirection: 'ltr' | 'rtl' = 'ltr') => {
		const rowStyle = /<div[^>]*style="([^"]*font-size:0;line-height:0;)"/.exec(
			forBrowser(html)
		)![1]!;
		const direction = /direction:(ltr|rtl)/.exec(rowStyle)?.[1] ?? documentDirection;
		return direction === 'rtl' ? mirror(sourceOrder(html)) : sourceOrder(html);
	};
	const wordOrder = (html: string, documentDirection: 'ltr' | 'rtl' = 'ltr') => {
		const table = /<!--\[if mso\]><table ([^>]*)><tr><!\[endif\]-->/.exec(html)![1]!;
		const direction = /dir="(ltr|rtl)"/.exec(table)?.[1] ?? documentDirection;
		return direction === 'rtl' ? mirror(sourceOrder(html)) : sourceOrder(html);
	};

	describe('text defaults', () => {
		it.each([true, false])(
			'gives each column the root font size and line height (stacking %s)',
			(mobileStacking) => {
				const html = fragment(row(2, { mobileStacking }));
				const columns = [
					...html.matchAll(/<div[^>]*style="(display:(?:inline-block|table-cell);[^"]*)"/g),
				];
				expect(columns).toHaveLength(2);
				for (const [, style] of columns) {
					expect(style).toContain('font-size:16px;line-height:normal;');
				}
				expect([
					...html.matchAll(/<!--\[if mso\]><td [^>]*font-size:16px;line-height:normal/g),
				]).toHaveLength(2);
			}
		);
	});

	describe('reverse stacking', () => {
		it.each([2, 3, 4, 5])(
			'stacks %i columns last to first and keeps the desktop order',
			(count) => {
				const html = fragment(row(count, { mobileStackOrder: 'reverse' }));
				const labels = LABELS.slice(0, count).join('');
				expect(sourceOrder(html)).toBe(mirror(labels));
				expect(browserOrder(html)).toBe(labels);
				expect(wordOrder(html)).toBe(labels);
				// The columns themselves keep reading in the document's direction.
				expect(html.match(/<div class="owlat-col" style="[^"]*direction:ltr;/g)).toHaveLength(
					count
				);
			}
		);

		it('leaves a column that opts out of stacking at its width', () => {
			const html = fragment(
				row(3, { mobileStackOrder: 'reverse', columnStyles: [{ stackOnMobile: false }, {}, {}] })
			);
			expect(html.match(/class="owlat-col"/g)).toHaveLength(2);
			expect(html).toContain('style="direction:rtl;text-align:left;font-size:0;line-height:0;"');
			expect(browserOrder(html)).toBe('ABC');
			expect(sourceOrder(html)).toBe('CBA');
		});

		it('keeps the source order when no column stacks', () => {
			const optedOut = { stackOnMobile: false };
			for (const content of [
				{ mobileStacking: false },
				{ columnStyles: [optedOut, optedOut, optedOut] },
			]) {
				const html = fragment(row(3, { mobileStackOrder: 'reverse', ...content }));
				expect(sourceOrder(html)).toBe('ABC');
				expect(browserOrder(html)).toBe('ABC');
			}
		});
	});

	describe('direction', () => {
		it.each([
			{ document: 'ltr', columns: undefined, visual: 'ABC' },
			{ document: 'ltr', columns: 'rtl', visual: 'CBA' },
			{ document: 'rtl', columns: undefined, visual: 'CBA' },
			{ document: 'rtl', columns: 'rtl', visual: 'CBA' },
			{ document: 'rtl', columns: 'ltr', visual: 'ABC' },
		] as const)(
			'shows $visual for $columns columns in an $document document',
			({ document, columns, visual }) => {
				for (const mobileStacking of [true, false]) {
					const block = row(3, { direction: columns, mobileStacking });
					const html = fragment(block, { direction: document });
					expect(browserOrder(html, document)).toBe(visual);
					expect(wordOrder(html, document)).toBe(visual);
					expect(sourceOrder(html)).toBe('ABC');
				}
				const reversed = fragment(row(3, { direction: columns, mobileStackOrder: 'reverse' }), {
					direction: document,
				});
				expect(browserOrder(reversed, document)).toBe(visual);
				expect(wordOrder(reversed, document)).toBe(visual);
				expect(sourceOrder(reversed)).toBe('CBA');
			}
		);

		it('keeps each custom width with its column in an RTL row', () => {
			const html = fragment(row(2, { columnWidths: [15, 85], direction: 'rtl' }));
			expect(msoWidths(html)).toEqual([90, 510]);
			expect(columnCss(html)).toEqual(['15% 89px', '85% 509px']);
		});
	});

	describe('gap', () => {
		/** Share of the row and margins of each column, in percent. */
		const shares = (html: string) =>
			[...forBrowser(html).matchAll(/style="(display:inline-block;[^"]*)"/g)].map(([, style]) => ({
				width: Number(/min-width:([\d.]+)%/.exec(style!)![1]),
				left: Number(/margin-left:([\d.]+)%/.exec(style!)?.[1] ?? 0),
				right: Number(/margin-right:([\d.]+)%/.exec(style!)?.[1] ?? 0),
			}));

		it.each([
			{ count: 2, ratio: 'equal' },
			{ count: 3, ratio: 'equal' },
			{ count: 5, ratio: 'equal' },
			{ count: 4, ratio: 'left-wide' },
			{ count: 5, ratio: 'right-wide' },
		] as const)(
			'lies only between $count $ratio columns, which keep their proportions',
			({ count, ratio }) => {
				const gap = 20;
				const html = fragment(row(count, { ratio, columnGap: gap }));
				const measured = shares(html);
				const gapShare = (gap / 600) * 100;
				const presets = getColumnWidths(count, ratio).map(
					(width) => Number.parseFloat(width) / 100
				);
				expect(measured).toHaveLength(count);
				for (const [i, { width, left, right }] of measured.entries()) {
					expect(left).toBe(0);
					expect(right).toBeCloseTo(i < count - 1 ? gapShare : 0, 1);
					expect(width).toBeCloseTo((100 - gapShare * (count - 1)) * presets[i]!, 1);
				}
				// The columns wrap onto a second line when the row passes 100%.
				const total = measured.reduce((sum, { width, right }) => sum + width + right, 0);
				expect(total).toBeLessThanOrEqual(100.001);
			}
		);

		it.each([true, false])('is a cell of its own in Outlook (stacking %s)', (mobileStacking) => {
			const html = fragment(row(3, { columnGap: 20, mobileStacking }));
			const cells = walkTags(forWord(html))
				.filter((tag) => tag.name === 'td' && tag.attrs.includes(' width="'))
				.map((tag) => Number(/ width="(\d+)"/.exec(tag.attrs)![1]));
			expect(cells).toEqual([187, 20, 186, 20, 187]);
		});

		it('is a cell between non-stacking columns', () => {
			const html = forBrowser(fragment(row(3, { columnGap: 20, mobileStacking: false })));
			expect(
				html.match(/<div style="display:table-cell;padding-left:20px;"><\/div>/g)
			).toHaveLength(2);
			expect(columnCss(html)).toEqual(['31.11% 187px', '31.11% 186px', '31.11% 187px']);
		});

		it('goes away where the columns stack', () => {
			expect(render(row(2, { columnGap: 20 }))).toContain('.owlat-col{margin:0!important}');
			const opted = render(
				row(3, {
					columnGap: 20,
					mobileStacking: false,
					columnStyles: [{}, {}, { stackOnMobile: true }],
				})
			);
			expect(
				opted.match(
					/<div class="owlat-hide-mobile" style="display:table-cell;padding-left:20px;">/g
				)
			).toHaveLength(1);
		});

		it('lies at the end of the line in the document, whichever way the row runs', () => {
			const sides = (direction: 'ltr' | 'rtl', content: Partial<ColumnsBlockContent>) =>
				shares(fragment(row(3, { columnGap: 20, ...content }), { direction })).map(
					({ left, right }) => (left ? 'left' : right ? 'right' : 'none')
				);
			expect(sides('ltr', {})).toEqual(['right', 'right', 'none']);
			expect(sides('ltr', { direction: 'rtl' })).toEqual(['none', 'right', 'right']);
			expect(sides('ltr', { mobileStackOrder: 'reverse' })).toEqual(['none', 'right', 'right']);
			expect(sides('rtl', {})).toEqual(['left', 'left', 'none']);
		});
	});

	describe('stacking without a media query', () => {
		/** The row width below which the first column's `calc()` fills the row. */
		const threshold = (block: EditorBlock, options?: Parameters<typeof renderEmailHtml>[1]) =>
			Number(/width:calc\(\((\d+)px - 100%\)\*999\)/.exec(render(block, options))![1]);

		it("starts at the row's share of a window at the breakpoint", () => {
			expect(threshold(row(2))).toBe(480);
			expect(threshold(row(2, { paddingLeft: 50, paddingRight: 50 }))).toBe(400);
			expect(threshold(row(2), { breakpoint: 400 })).toBe(400);
		});

		it('never starts at the full width of the email', () => {
			expect(threshold(row(2), { breakpoint: 900 })).toBe(599);
		});

		it('keeps the shares above the breakpoint in a client with media queries but no calc()', () => {
			const html = render(row(2));
			expect(html).toContain('<div class="owlat-cols-480" ');
			expect(html).toContain(
				'@media only screen and (min-width:481px){.owlat-cols-480 .owlat-col{width:0!important;'
			);
		});

		it('leaves columns that do not stack alone', () => {
			const optedOut = { stackOnMobile: false };
			for (const content of [
				{ mobileStacking: false },
				{ mobileStacking: false, columnStyles: [{}, { stackOnMobile: true }] },
				{ columnStyles: [optedOut, optedOut] },
			]) {
				expect(render(row(2, content))).not.toContain('calc(');
			}
		});
	});

	describe('column box', () => {
		const styled = {
			columnStyles: [
				{
					backgroundColor: '#fde68a',
					paddingTop: 5,
					paddingRight: 6,
					paddingBottom: 7,
					paddingLeft: 8,
					borderWidth: 2,
					borderStyle: 'solid' as const,
					borderColor: '#ff0000',
				},
			],
		};
		const box = 'background-color:#fde68a;padding:5px 6px 7px 8px;border:2px solid #ff0000;';

		it('is drawn once in Outlook, on the column cell', () => {
			for (const mobileStacking of [true, false]) {
				const word = forWord(fragment(row(2, { ...styled, columnGap: 20, mobileStacking })));
				const drawn = walkTags(word).filter((tag) => tag.attrs.includes('#fde68a'));
				expect(drawn.map((tag) => tag.name)).toEqual(['td']);
				expect(drawn[0]!.attrs).toContain(' width="290"');
				expect(drawn[0]!.attrs).toContain(box);
			}
		});

		it('leaves the gap outside the background and border', () => {
			const html = forBrowser(fragment(row(2, { ...styled, columnGap: 20 })));
			expect(html).toMatch(
				new RegExp(
					`margin-right:3.33%;[^"]*"><div class="owlat-own-bg" style="${box.replace(/[()]/g, '\\$&')}">`
				)
			);
		});

		it('puts no padding or border on an inline-block column, whose width they would add to', () => {
			for (const columnGap of [0, 20]) {
				const html = forBrowser(fragment(row(2, { ...styled, columnGap })));
				const sized = [...html.matchAll(/style="(display:inline-block;[^"]*)"/g)];
				expect(sized).toHaveLength(2);
				for (const [, style] of sized) expect(style).not.toMatch(/padding|border/);
				expect(html).toContain(`<div class="owlat-own-bg" style="${box}">`);
			}
		});

		it('sizes the items for the space inside the padding and border', () => {
			const image = {
				id: 'img',
				type: 'image' as const,
				content: {
					src: 'https://example.com/a.png',
					alt: 'A',
					width: 100,
					align: 'center' as const,
				},
			} as ColumnsBlockContent['columns'][number][number];
			const html = fragment(row(2, { ...styled, columnGap: 20, columns: [[image], [image]] }));
			expect([...html.matchAll(/<img[^>]* width="(\d+)"/g)].map((m) => Number(m[1]))).toEqual([
				290 - 14 - 4,
				290,
			]);
		});
	});

	describe('in a container', () => {
		const nested = (content: object = {}) =>
			fragment({
				id: 'c',
				type: 'container',
				content: { paddingLeft: 0, paddingRight: 0, items: [row(2, content)] },
			} as unknown as EditorBlock);
		const NO_PADDING = {
			paddingTop: undefined,
			paddingRight: undefined,
			paddingBottom: undefined,
			paddingLeft: undefined,
		};

		it('draw their own box, with the columns inside it', () => {
			const boxed = nested({
				backgroundColor: '#dbeafe',
				borderRadius: 8,
				borderWidth: 2,
				borderStyle: 'solid',
				borderColor: '#1e3a8a',
				paddingTop: 12,
				paddingRight: 18,
				paddingBottom: 12,
				paddingLeft: 18,
			});
			expect(boxed).toMatch(
				/ class="owlat-own-bg" style="background-color:#dbeafe;border:2px solid #1e3a8a;border-radius:8px;[^"]*"><tr><td style="padding:12px 18px 12px 18px"><!--\[if mso\]>/
			);
			expect(msoWidths(boxed)).toEqual([280, 280]);
		});

		it('draw a padding or margin of their own without a background', () => {
			expect(nested({ paddingTop: 30 })).toContain('<td style="padding:30px 0px 8px 0px"><!--[if');
			expect(nested({ ...NO_PADDING, marginBottom: 24 })).toContain(
				'<td style="padding:0px 0px 24px 0px">'
			);
		});

		it('add nothing around the row when they set none of it', () => {
			const plain = nested(NO_PADDING);
			// The cells of the two texts, and none around the columns.
			expect(plain.match(/padding:8px 0/g)).toHaveLength(2);
			const invisible = { borderRadius: 8, backgroundColor: 'transparent' };
			expect(nested(DEFAULT_BLOCK_PADDING)).toBe(plain);
			expect(nested({ ...DEFAULT_BLOCK_PADDING, ...invisible })).toBe(plain);
			expect(msoWidths(plain)).toEqual([300, 300]);
		});
	});

	it('resolves to well-formed markup in Outlook and in other clients', () => {
		const contents: Partial<ColumnsBlockContent>[] = [
			{},
			{ columnGap: 20, columnStyles: [{ backgroundColor: '#fde68a' }] },
			{ mobileStacking: false, columnGap: 20 },
			{ mobileStackOrder: 'reverse' },
			{ direction: 'rtl', columns: [[], [], []] },
		];
		for (const content of contents) {
			const html = fragment(row(3, content));
			for (const resolved of [forWord(html), forBrowser(html)]) {
				for (const tag of walkTags(resolved)) {
					if (tag.name === 'td') expect(tag.parent).toBe('tr');
					if (tag.name === 'tr') expect(tag.parent).toBe('table');
					if (tag.parent === 'tr') expect(tag.name).toBe('td');
				}
			}
		}
	});

	describe('validation', () => {
		const codes = (block: EditorBlock) => validateBlocks([block]).issues.map((i) => i.code);

		it('accepts five columns and rejects six', () => {
			expect(codes(fiveColumns())).not.toContain('COLUMNS_COUNT_INVALID');
			expect(
				codes(fiveColumns({ columnCount: 6 as ColumnsBlockContent['columnCount'] }))
			).toContain('COLUMNS_COUNT_INVALID');
		});

		it('accepts valid custom widths', () => {
			expect(codes(makeColumnsBlock({ columnWidths: [15, 85] }))).not.toContain(
				'COLUMNS_WIDTHS_INVALID'
			);
		});

		it('flags custom widths of the wrong length, sum or minimum', () => {
			for (const columnWidths of [[100], [40, 50], [5, 95], [33.5, 66.5]]) {
				expect(codes(makeColumnsBlock({ columnWidths }))).toContain('COLUMNS_WIDTHS_INVALID');
			}
		});
	});
});
