/** Where one column sits in its row. Pixel values are whole numbers. */
export interface ColumnGeometry {
	/** Width of the column without the gap around it, borders and padding included. */
	width: number;
	/** The same width as a percentage of the row, for a row with separate gap cells. */
	widthPercent: string;
	/** Width of the column together with its share of the gaps. */
	outerWidth: number;
	/** The same width as a percentage of the row. The columns never pass 100% together. */
	outerWidthPercent: string;
	/** The column's share of the gap on its left and right. */
	gapLeft: number;
	gapRight: number;
}

export interface RowGeometry {
	columns: ColumnGeometry[];
	gap: number;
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
 * Lays out a row of columns, given left to right, the way the editor's flex
 * row does: the gap lies only between columns, and what remains is divided in
 * proportion to `widths`.
 *
 * Inline-block columns have to carry the gap as padding, so each gap is split
 * between its two neighbours. The split gives every column padding in
 * proportion to its width where it can; its outer width is then exactly its
 * preset percentage, and the proportions hold at any row width.
 */
export const layoutRow = (
	rowWidth: number,
	widths: readonly number[],
	requestedGap: number
): RowGeometry => {
	const count = widths.length;
	const total = sum(widths);
	const gap = Math.max(0, Math.min(Math.round(requestedGap), Math.floor(rowWidth / count)));
	const gaps = gap * (count - 1);
	const shares = widths.map((width) => width / total);
	const exactWidths = shares.map((share) => share * (rowWidth - gaps));

	const left: number[] = [];
	const right: number[] = [];
	for (const [i, share] of shares.entries()) {
		const leftGap = i === 0 ? 0 : gap - right[i - 1]!;
		left.push(leftGap);
		right.push(i === count - 1 ? 0 : Math.min(gap, Math.max(0, share * gaps - leftGap)));
	}
	const exactOuterWidths = exactWidths.map((width, i) => left[i]! + width + right[i]!);

	const pixelWidths = wholePixels(exactWidths);
	const pixelOuterWidths = wholePixels(exactOuterWidths);
	return {
		gap,
		columns: exactWidths.map((width, i) => ({
			width: pixelWidths[i]!,
			widthPercent: percent(width / rowWidth),
			outerWidth: pixelOuterWidths[i]!,
			outerWidthPercent: percent(exactOuterWidths[i]! / rowWidth),
			gapLeft: i === 0 ? 0 : gap - Math.round(right[i - 1]!),
			gapRight: Math.round(right[i]!),
		})),
	};
};
