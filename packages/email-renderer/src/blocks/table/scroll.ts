/** A table that scrolls sideways on iPhones and fits the screen of other phones. */

import type { TableBlockContent } from '@owlat/shared';
import { longestRun, longWordStyles } from '../../helpers/text';
import { px } from '../../helpers/padding';
import { IOS_ENGINE_QUERY } from '../../simulators/overflow';
import type { RenderContext } from '../../types';
import { gridColumns } from './grid';

/** Cells set no font size, so they have the one every client starts from. */
export const CELL_FONT_SIZE = 16;

/** The box around a table that scrolls. */
export const SCROLL_CLASS = 'owlat-table-scroll';
/** On the box of a table that breaks words where it cannot scroll. */
export const FIT_CLASS = 'owlat-table-fit';

/** The narrowest phone the words are measured for. */
const PHONE_WIDTH = 320;

/**
 * Whether every column has room for its longest word on a phone. A table that
 * may break words breaks some that would fit, so only one that needs it does. A
 * character counts as half the font size wide, and a word that is long enough
 * to break by itself takes no room.
 */
export const wordsFitPhone = (
	content: TableBlockContent,
	cellPadding: number,
	width: number,
	baseWidth: number
): boolean => {
	const longest: number[] = [];
	const measure = (value: string, column: number) => {
		const text = String(value);
		const breaksItself = longWordStyles(text, CELL_FONT_SIZE, width).length > 0;
		longest[column] = Math.max(longest[column] ?? 0, breaksItself ? 0 : longestRun(text));
	};
	const cells = content.cells ?? [];
	const grid = gridColumns(cells);
	for (const [rowIdx, row] of cells.entries()) {
		for (const [colIdx, cell] of row.entries()) {
			// A merged cell has the room of all its columns.
			measure(px(cell.colSpan, 0) > 1 ? '' : cell.content, grid[rowIdx]![colIdx]!);
		}
	}
	// The table shows its rows only without cells.
	const rows = cells.length > 0 ? [] : content.rows;
	for (const row of [content.headers, content.footerRow ?? [], ...rows]) {
		for (const [colIdx, text] of row.entries()) measure(text, colIdx);
	}
	const needed = longest.reduce(
		(sum, length) => sum + (length * CELL_FONT_SIZE) / 2 + 2 * cellPadding + 1,
		0
	);
	return needed <= PHONE_WIDTH - (baseWidth - width);
};

/**
 * The Android apps of Gmail, Outlook, Yahoo, Proton Mail and GMX cut an
 * `overflow` box off without scrolling to the rest, so no client but the ones on
 * iPhones may get one. Its condition is false in every engine on Android, also
 * in an app that keeps `@supports`.
 *
 * The cells inherit the breaking from the box, so those with a long word keep
 * their own. Orange follows `!important` only after a space.
 */
export const scrollRules = (ctx: RenderContext): string[] => [
	`.${FIT_CLASS}{word-break:break-word !important;word-wrap:anywhere !important}`,
	`@supports ${IOS_ENGINE_QUERY}{${[
		// Without a width of its own the box does not widen the email to the table's.
		`.${SCROLL_CLASS}{width:0!important;min-width:100%!important;overflow-x:auto!important}`,
		`.${FIT_CLASS}{word-break:normal!important;word-wrap:normal!important}`,
		`.${SCROLL_CLASS} .owlat-data-table{width:max-content!important;min-width:100%!important;max-width:${ctx.baseWidth}px!important}`,
	].join('')}}`,
];
