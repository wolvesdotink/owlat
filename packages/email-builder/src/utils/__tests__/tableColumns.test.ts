import { describe, expect, it } from 'vitest';
import type { TableBlockContent } from '../../types';
import { tableColumnCount, withColumnOrder, withColumnHidden } from '../tableColumns';

const table = (extra: Partial<TableBlockContent> = {}): TableBlockContent =>
	({
		headers: ['A', 'B', 'C'],
		rows: [
			['a1', 'b1', 'c1'],
			['a2', 'b2', 'c2'],
		],
		...extra,
	}) as TableBlockContent;

describe('withColumnOrder', () => {
	it('moves cells, footer, column settings and hidden columns with their header', () => {
		const change = withColumnOrder(
			table({
				footerRow: ['fa', 'fb', 'fc'],
				columns: [{ width: '60%' }, {}, { textAlign: 'right' }],
				cells: [[{ content: 'a' }, { content: 'b' }, { content: 'c' }]],
				hideOnMobileColumns: [2],
			}),
			['C', 'A', 'B'],
			[2, 0, 1]
		);
		expect(change).toEqual({
			headers: ['C', 'A', 'B'],
			rows: [
				['c1', 'a1', 'b1'],
				['c2', 'a2', 'b2'],
			],
			footerRow: ['fc', 'fa', 'fb'],
			columns: [{ textAlign: 'right' }, { width: '60%' }, {}],
			cells: [[{ content: 'c' }, { content: 'a' }, { content: 'b' }]],
			hideOnMobileColumns: [0],
		});
	});

	it('removes a column everywhere and shifts the hidden ones after it', () => {
		const content = table({ hideOnMobileColumns: [0, 2] });
		expect(withColumnOrder(content, ['B', 'C'], [1, 2])).toEqual({
			headers: ['B', 'C'],
			rows: [
				['b1', 'c1'],
				['b2', 'c2'],
			],
			hideOnMobileColumns: [1],
		});
	});

	it('adds an empty cell for a new column and leaves the hidden columns alone', () => {
		const change = withColumnOrder(
			table({ hideOnMobileColumns: [1] }),
			['A', 'B', 'C', ''],
			[0, 1, 2, 3]
		);
		expect(change.rows).toEqual([
			['a1', 'b1', 'c1', ''],
			['a2', 'b2', 'c2', ''],
		]);
		expect(change.hideOnMobileColumns).toEqual([1]);
	});

	it('gives a new header the cells that had none, and keeps cells past the headers', () => {
		const content = table({ headers: ['A'], hideOnMobileColumns: [2] });
		expect(withColumnOrder(content, ['A', ''], [0, 1]).rows).toEqual(content.rows);
		const removed = withColumnOrder(content, [], []);
		expect(removed.rows).toEqual([
			['b1', 'c1'],
			['b2', 'c2'],
		]);
		expect(removed.hideOnMobileColumns).toEqual([1]);
	});

	it('shows everything again when only hidden columns would be left', () => {
		const change = withColumnOrder(table({ hideOnMobileColumns: [1, 2] }), ['B', 'C'], [1, 2]);
		expect(change.hideOnMobileColumns).toEqual([]);
	});

	it('leaves merged cells where they are', () => {
		const cells = [[{ content: 'wide', colSpan: 2 }, { content: 'c' }]];
		expect(withColumnOrder(table({ cells }), ['B', 'A', 'C'], [1, 0, 2])).not.toHaveProperty(
			'cells'
		);
	});
});

describe('withColumnHidden', () => {
	it('keeps the list sorted, unique and inside the table', () => {
		const content = table({ hideOnMobileColumns: [2, 2, 9] });
		expect(withColumnHidden(content, 0, true)).toEqual([0, 2]);
		expect(withColumnHidden(content, 2, false)).toEqual([]);
	});

	it('refuses to hide the last visible column', () => {
		expect(withColumnHidden(table({ hideOnMobileColumns: [0, 1] }), 2, true)).toEqual([0, 1]);
	});
});

it('counts columns by the widest part of the table', () => {
	expect(tableColumnCount(table({ headers: [] }))).toBe(3);
	expect(tableColumnCount(table({ cells: [[{ content: 'x', colSpan: 4 }]] }))).toBe(4);
});
