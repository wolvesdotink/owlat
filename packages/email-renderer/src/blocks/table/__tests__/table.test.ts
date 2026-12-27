import { describe, it, expect } from 'vitest';
import { renderEmailHtml } from '../../../renderer';
import type {
	EditorBlock,
	EmailTheme,
	TableBlockContent,
	TableCell,
	TableColumn,
} from '@owlat/shared';

const styleText = (html: string): string =>
	(html.match(/<style[^>]*>[\s\S]*?<\/style>/g) ?? []).join('\n');

describe('Enhanced Table Block', () => {
	const makeTableBlock = (content: Partial<TableBlockContent>): EditorBlock => ({
		id: 'table-1',
		type: 'table',
		content: {
			headers: ['Name', 'Amount', 'Status'],
			rows: [
				['Item 1', '$100', 'Paid'],
				['Item 2', '$200', 'Pending'],
			],
			headerBackgroundColor: '#f5f5f5',
			headerTextColor: '#333333',
			borderColor: '#e0e0e0',
			striped: false,
			stripeColor: '#fafafa',
			cellPadding: 8,
			textAlign: 'left',
			...content,
		} as TableBlockContent,
	});

	it('should render rich cells with colSpan', () => {
		const cells: TableCell[][] = [
			[{ content: 'Full Width', colSpan: 3, fontWeight: 700 }],
			[{ content: 'A' }, { content: 'B' }, { content: 'C' }],
		];
		const html = renderEmailHtml([makeTableBlock({ cells, rows: [] })], { inlineCss: false });
		expect(html).toContain('colspan="3"');
		expect(html).toContain('font-weight:700');
		expect(html).toContain('Full Width');
	});

	it('should render rich cells with rowSpan', () => {
		const cells: TableCell[][] = [
			[{ content: 'Spans 2 rows', rowSpan: 2 }, { content: 'B1' }],
			[{ content: 'B2' }],
		];
		const html = renderEmailHtml([makeTableBlock({ cells, rows: [] })], { inlineCss: false });
		expect(html).toContain('rowspan="2"');
	});

	it('should render per-cell background color', () => {
		const cells: TableCell[][] = [
			[{ content: 'Highlighted', backgroundColor: '#ffff00' }, { content: 'Normal' }],
		];
		const html = renderEmailHtml([makeTableBlock({ cells, rows: [] })], { inlineCss: false });
		expect(html).toContain('background-color:#ffff00');
	});

	it('should render per-column widths', () => {
		const columns: TableColumn[] = [
			{ width: '40%' },
			{ width: '30%', textAlign: 'right' },
			{ width: '30%' },
		];
		const html = renderEmailHtml([makeTableBlock({ columns })], { inlineCss: false });
		expect(html).toContain('<colgroup>');
		expect(html).toContain('width="40%"');
	});

	it('should render per-column text alignment', () => {
		const columns: TableColumn[] = [{ textAlign: 'left' }, { textAlign: 'right' }];
		const html = renderEmailHtml(
			[
				makeTableBlock({
					columns,
					headers: ['Name', 'Amount'],
					rows: [['Item', '$100']],
				}),
			],
			{ inlineCss: false }
		);
		expect(html).toContain('text-align:right');
	});

	it('should render footer row', () => {
		const html = renderEmailHtml(
			[
				makeTableBlock({
					footerRow: ['Total', '', '$300'],
				}),
			],
			{ inlineCss: false }
		);
		expect(html).toContain('<tfoot>');
		expect(html).toContain('Total');
		expect(html).toContain('$300');
	});

	it('should render table caption', () => {
		const html = renderEmailHtml(
			[
				makeTableBlock({
					captionText: 'Order Summary',
				}),
			],
			{ inlineCss: false }
		);
		expect(html).toContain('<caption');
		expect(html).toContain('Order Summary');
	});

	it('keeps the border colour out of the document style rules', () => {
		const html = renderEmailHtml(
			[makeTableBlock({ responsiveMode: 'stack', borderColor: 'red}body{display:none}' })],
			{ inlineCss: false }
		);
		const css = styleText(html);
		expect(css).toContain('.owlat-table-stack');
		expect(css).not.toContain('red}body');
	});

	const dataTable = (html: string): string =>
		/<table[^>]*class="owlat-data-table[\s\S]*?<\/table>/.exec(html)![0];
	const cellsOf = (html: string): string[] =>
		dataTable(html).match(/<t[dh][ >][\s\S]*?<\/t[dh]>/g) ?? [];
	const cellWith = (html: string, text: string): string =>
		cellsOf(html).find((cell) => cell.endsWith(`>${text}</td>`) || cell.endsWith(`>${text}</th>`))!;

	it('leaves the data table its table semantics and keeps the layout tables presentational', () => {
		const html = renderEmailHtml([makeTableBlock({ captionText: 'Orders' })]);
		expect(dataTable(html)).not.toContain('role=');
		expect(dataTable(html).match(/<th scope="col"/g)).toHaveLength(3);
		const layout = html.match(/<table[^>]*data-block-id="table-1"[^>]*>/)![0];
		expect(layout).toContain('role="presentation"');
	});

	describe('stack mode', () => {
		it('stacks only the tables that ask for it, with one shared set of rules', () => {
			const plain = makeTableBlock({});
			const stacked = (id: string, borderColor: string): EditorBlock => ({
				...makeTableBlock({ responsiveMode: 'stack', borderColor }),
				id,
			});
			const one = renderEmailHtml([stacked('a', '#111111')]);
			const many = renderEmailHtml([stacked('a', '#111111'), plain, stacked('b', '#222222')]);
			expect(styleText(many)).toBe(styleText(one));
			expect(styleText(one)).not.toContain('.owlat-data-table');
			expect(many.match(/<table[^>]*class="owlat-data-table owlat-table-stack"/g)).toHaveLength(2);
			expect(many.match(/<table[^>]*class="owlat-data-table"/g)).toHaveLength(1);
		});

		it('needs no pseudo-element, pseudo-class or attribute selector', () => {
			const css = styleText(renderEmailHtml([makeTableBlock({ responsiveMode: 'stack' })]));
			const rules = css.split('\n').filter((rule) => rule.startsWith('.owlat-table-stack'));
			expect(rules.length).toBeGreaterThan(0);
			for (const rule of rules) expect(rule.slice(0, rule.indexOf('{'))).not.toMatch(/[:[]/);
			expect(rules.join('')).not.toContain('attr(');
		});

		it('writes the column name into each body cell, hidden until the table stacks', () => {
			const html = renderEmailHtml([
				makeTableBlock({ responsiveMode: 'stack', headers: ['Name', 'A & B', ''] }),
			]);
			expect(cellWith(html, 'Item 1')).toMatch(
				/<span class="owlat-stack-label" style="display:none;[^"]*">Name<\/span>Item 1/
			);
			expect(cellWith(html, '$100')).toContain('>A &amp; B</span>$100');
			expect(cellWith(html, 'Paid')).not.toContain('owlat-stack-label');
			expect(styleText(html)).toMatch(/\.owlat-table-stack \.owlat-stack-label\{display:block!/);
		});

		it('labels footer values but not the footer title, and drops empty footer cells', () => {
			const html = renderEmailHtml([
				makeTableBlock({ responsiveMode: 'stack', footerRow: ['Total', '', '$300'] }),
			]);
			expect(cellWith(html, 'Total')).not.toContain('owlat-stack-label');
			expect(cellWith(html, '$300')).toContain('>Status</span>$300');
			expect(dataTable(html).match(/owlat-stack-empty/g)).toHaveLength(1);
		});

		it('leaves a gap after every row but the last', () => {
			const rowClasses = (content: Partial<TableBlockContent>) =>
				[
					...dataTable(
						renderEmailHtml([makeTableBlock({ responsiveMode: 'stack', ...content })])
					).matchAll(/<tr([^>]*)>/g),
				].map((match) => match[1]!.includes('owlat-stack-gap'));
			expect(rowClasses({})).toEqual([false, true, false]);
			expect(rowClasses({ footerRow: ['Total', '', '$300'] })).toEqual([false, true, true, false]);
		});
	});

	describe('hide-columns mode', () => {
		const hidden = (html: string) =>
			cellsOf(html).map((cell) => /class="[^"]*owlat-hide-col/.test(cell));

		it('marks the header, body, footer and <col> of a hidden column by class', () => {
			const html = renderEmailHtml([
				makeTableBlock({
					responsiveMode: 'hide-columns',
					hideOnMobileColumns: [0, 2],
					columns: [{ width: '50%' }, { width: '25%' }, { width: '25%' }],
					footerRow: ['Total', '$300', ''],
				}),
			]);
			expect(hidden(html)).toEqual(Array.from({ length: 4 }, () => [true, false, true]).flat());
			expect(
				dataTable(html)
					.match(/<col [^>]*>/g)!
					.map((col) => col.includes('hide-col'))
			).toEqual([true, false, true]);
			expect(styleText(html)).toContain('\n.owlat-hide-col{display:none!important}');
		});

		it('follows the grid column of merged cells', () => {
			const html = renderEmailHtml([
				makeTableBlock({
					responsiveMode: 'hide-columns',
					hideOnMobileColumns: [2],
					headers: [],
					rows: [],
					cells: [
						[{ content: 'tall', rowSpan: 2 }, { content: 'b1' }, { content: 'c1' }],
						[{ content: 'b2' }, { content: 'c2' }],
						[{ content: 'wide', colSpan: 2 }, { content: 'c3' }],
						[{ content: 'a4' }, { content: 'partly hidden', colSpan: 2 }],
					],
				}),
			]);
			const names = cellsOf(html).filter((cell) => cell.includes('owlat-hide-col'));
			expect(names.map((cell) => cell.replace(/<[^>]*>/g, ''))).toEqual(['c1', 'c2', 'c3']);
		});

		it('adds the rule once for several tables', () => {
			const table = makeTableBlock({ responsiveMode: 'hide-columns', hideOnMobileColumns: [1] });
			const css = styleText(renderEmailHtml([table, { ...table, id: 'table-2' }]));
			expect(css.match(/\.owlat-hide-col\{/g)).toHaveLength(1);
		});
	});

	it('marks header, footer, stripe and cell backgrounds so dark mode keeps their text', () => {
		const own = (cell: string) => /class="[^"]*owlat-own-bg/.test(cell);
		const html = renderEmailHtml([
			makeTableBlock({ striped: true, footerRow: ['Total', '', '$300'] }),
		]);
		expect(own(cellWith(html, 'Name'))).toBe(true);
		expect(own(cellWith(html, 'Item 1'))).toBe(false);
		expect(own(cellWith(html, 'Item 2'))).toBe(true);
		expect(own(cellWith(html, 'Total'))).toBe(true);

		const rich = renderEmailHtml([
			makeTableBlock({
				cells: [[{ content: 'marked', backgroundColor: '#ffff00' }, { content: 'plain' }]],
				headerBackgroundColor: 'transparent',
			}),
		]);
		expect(own(cellWith(rich, 'marked'))).toBe(true);
		expect(own(cellWith(rich, 'plain'))).toBe(false);
		expect(own(cellWith(rich, 'Name'))).toBe(false);
	});

	it("writes body cells in the theme's text colour, and in none without one", () => {
		const contents = {
			rows: makeTableBlock({ striped: true }),
			cells: makeTableBlock({
				rows: [],
				cells: [[{ content: 'Item 1' }, { content: 'Item 2', backgroundColor: '#ffff00' }]],
			}),
		};
		for (const [shape, table] of Object.entries(contents)) {
			const inkOf = (cell: string, theme?: EmailTheme) =>
				/[;"]color:([^;"]*)/.exec(cellWith(renderEmailHtml([table], { theme }), cell))?.[1];
			for (const cell of ['Item 1', 'Item 2']) {
				expect(inkOf(cell, { bodyTextColor: '#1f2937' }), `${cell} of ${shape}`).toBe('#1f2937');
				expect(inkOf(cell), `${cell} of ${shape}`).toBeUndefined();
			}
			expect(inkOf('Name', { bodyTextColor: '#1f2937' }), shape).toBe('#333333');
		}
	});
});
