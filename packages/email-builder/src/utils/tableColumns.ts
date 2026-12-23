import type { TableBlockContent, TableCell } from '../types';

const spanOf = (span: number | undefined): number => Math.max(Number(span) || 1, 1);

/** How many columns a table has, by its widest part: rows may have more cells than headers. */
export function tableColumnCount(content: TableBlockContent): number {
	const rowWidths = content.cells?.length
		? content.cells.map((row) => row.reduce((width, cell) => width + spanOf(cell.colSpan), 0))
		: (content.rows ?? []).map((row) => row.length);
	return Math.max(content.headers?.length ?? 0, ...rowWidths);
}

/** The hidden columns that exist, in order. Stored lists come from the API too. */
function normalizeHidden(hidden: readonly number[] | undefined, count: number): number[] {
	return [...new Set(hidden ?? [])]
		.filter((index) => Number.isInteger(index) && index >= 0 && index < count)
		.sort((a, b) => a - b);
}

/** `hideOnMobileColumns` after hiding or showing one column. The last visible one stays. */
export function withColumnHidden(
	content: TableBlockContent,
	column: number,
	hide: boolean
): number[] {
	const count = tableColumnCount(content);
	const hidden = normalizeHidden(content.hideOnMobileColumns, count);
	if (!hide) return hidden.filter((index) => index !== column);
	const next = normalizeHidden([...hidden, column], count);
	return next.length < count ? next : hidden;
}

/**
 * The fields to write when headers are added, removed or moved. A header is
 * its whole column, so the cells, the footer, the column settings and the
 * hidden columns go with it.
 *
 * `order` names the old position of each header in `headers`; a new header has
 * the position after the last old one, and takes over the cells that are
 * already there without a header. Merged cells belong to several columns, so a
 * table that has any keeps its rich cells as they are.
 */
export function withColumnOrder(
	content: TableBlockContent,
	headers: string[],
	order: readonly number[]
): Partial<TableBlockContent> {
	const oldCount = content.headers?.length ?? 0;
	const replaced = Math.max(oldCount, ...order.map((index) => index + 1));
	const reorder = <T>(list: readonly T[], blank: () => T): T[] => [
		...order.map((index) => list[index] ?? blank()),
		...list.slice(replaced),
	];

	const change: Partial<TableBlockContent> = { headers };
	if (content.rows) change.rows = content.rows.map((row) => reorder(row, () => ''));
	if (content.footerRow?.length) change.footerRow = reorder(content.footerRow, () => '');
	if (content.columns?.length) change.columns = reorder(content.columns, () => ({}));
	const merged = content.cells?.some((row) =>
		row.some((cell) => spanOf(cell.colSpan) > 1 || spanOf(cell.rowSpan) > 1)
	);
	if (content.cells?.length && !merged) {
		change.cells = content.cells.map((row) => reorder<TableCell>(row, () => ({ content: '' })));
	}

	if (content.hideOnMobileColumns?.length) {
		const count = tableColumnCount({ ...content, ...change });
		const moved = content.hideOnMobileColumns.map((index) =>
			index < replaced ? order.indexOf(index) : index - replaced + order.length
		);
		const hidden = normalizeHidden(moved, count);
		// Hiding every remaining column would leave an empty table on mobile.
		change.hideOnMobileColumns = hidden.length < count ? hidden : [];
	}
	return change;
}
