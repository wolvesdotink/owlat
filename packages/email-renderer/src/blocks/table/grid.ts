import type { TableCell } from '@owlat/shared';
import { px } from '../../helpers/padding';

/**
 * The grid column each cell starts in. A cell's position in its row is not its
 * column when a cell before it spans columns, or one above it spans rows.
 */
export const gridColumns = (rows: readonly TableCell[][]): number[][] => {
	let spans: { start: number; end: number; rowsLeft: number }[] = [];
	return rows.map((row) => {
		const above = spans;
		spans = above
			.filter((span) => span.rowsLeft > 1)
			.map((span) => ({ ...span, rowsLeft: span.rowsLeft - 1 }));
		let next = 0;
		return row.map((cell) => {
			let blocking = above.find((span) => next >= span.start && next < span.end);
			while (blocking) {
				next = blocking.end;
				blocking = above.find((span) => next >= span.start && next < span.end);
			}
			const start = next;
			next += Math.max(px(cell.colSpan, 0), 1);
			const rowSpan = px(cell.rowSpan, 0);
			if (rowSpan > 1) spans.push({ start, end: next, rowsLeft: rowSpan - 1 });
			return start;
		});
	});
};
