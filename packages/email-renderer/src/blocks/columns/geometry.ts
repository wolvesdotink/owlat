/** How wide one column of a row is. */
export interface ColumnGeometry {
	/** Whole pixels without the gap around it, borders and padding included. */
	width: number;
	/** The same width as a percentage of the row. */
	widthPercent: string;
}

export interface RowGeometry {
	columns: ColumnGeometry[];
	gap: number;
	/** The gap as a percentage of the row. With the columns it never passes 100%. */
	gapPercent: string;
	/** What the gap leaves of the row, as a percentage. */
	besideGapPercent: string;
}

/** Rounded down, so inline-block columns never add up to more than their row and wrap. */
const percent = (share: number): string => `${Math.floor(share * 10000 + 1e-6) / 100}%`;

const sum = (values: readonly number[]): number =>
	values.reduce((total, value) => total + value, 0);

/** Whole pixels whose running total stays within half a pixel of the exact one. */
const wholePixels = (exact: readonly number[]): number[] =>
	exact.map(
		(value, i) =>
			Math.round(sum(exact.slice(0, i)) + value + 1e-6) - Math.round(sum(exact.slice(0, i)) + 1e-6)
	);

/**
 * Lays out a row of columns the way the editor's flex row does: the gap lies
 * only between columns, and what remains is divided in proportion to `widths`.
 */
export const layoutRow = (
	rowWidth: number,
	widths: readonly number[],
	requestedGap: number
): RowGeometry => {
	const count = widths.length;
	const total = sum(widths);
	const gap = Math.max(0, Math.min(Math.round(requestedGap), Math.floor(rowWidth / count)));
	const exactWidths = widths.map((width) => (width / total) * (rowWidth - gap * (count - 1)));
	const pixelWidths = wholePixels(exactWidths);
	return {
		gap,
		gapPercent: percent(gap / rowWidth),
		besideGapPercent: percent(1 - gap / rowWidth),
		columns: exactWidths.map((width, i) => ({
			width: pixelWidths[i]!,
			widthPercent: percent(width / rowWidth),
		})),
	};
};
