/**
 * Block module: table.
 *
 * Native data table with rich cells (colSpan/rowSpan/per-cell styling),
 * per-column widths, footer rows, captions, and responsive modes
 * (stack / scroll / hide-columns).
 *
 * Root placement only — nesting a data table inside a column or container is
 * possible in theory but pathologically narrow.
 */

import {
	fullSupport,
	type TableBlockContent,
	type TableCell,
	type TableResponsiveMode,
} from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import type { RenderContext } from '../../types';
import { escapeHtml, escapeAttr, escapeCss } from '../../sanitize';
import { stripHtml } from '../../helpers/text';
import { px } from '../../helpers/padding';
import { OWN_BACKGROUND_CLASS } from '../../helpers/table';
import {
	checkShape,
	isString,
	isBoolean,
	isNumber,
	isArray,
	isOneOf,
} from '../../helpers/validation';
import { mobileRules } from '../../helpers/clientSupport';

const TABLE_ALIGNS = ['left', 'center', 'right'] as const;

/** The table's own class in stack mode, which scopes every stacking rule to it. */
const STACK_CLASS = 'owlat-table-stack';

/**
 * The stacked layout: one bordered card per row, one line per cell. Every
 * stacked table shares these rules, so nothing here depends on its content;
 * border colours come from the inline styles. Gmail drops pseudo-classes and
 * pseudo-elements, hence a class for the first cell and for the gap, and
 * labels that are real elements. The table parts become blocks too, because
 * rows left inside a table layout would be as narrow as its first column.
 */
const STACK_RULES: readonly string[] = [
	`.${STACK_CLASS} thead,.${STACK_CLASS} colgroup,.${STACK_CLASS} .owlat-stack-empty{display:none!important}`,
	`.${STACK_CLASS},.${STACK_CLASS} caption,.${STACK_CLASS} tbody,.${STACK_CLASS} tfoot,.${STACK_CLASS} tr{display:block!important}`,
	`.${STACK_CLASS}{border-width:0!important}`,
	`.${STACK_CLASS} td{display:block!important;overflow:hidden!important;border-top-width:0!important;text-align:right!important}`,
	`.${STACK_CLASS} .owlat-stack-first{border-top-width:1px!important}`,
	`.${STACK_CLASS} .owlat-stack-gap{margin-bottom:8px!important}`,
	`.${STACK_CLASS} .owlat-stack-label{display:block!important;float:left!important;max-width:50%!important;padding-right:12px!important;text-align:left!important}`,
];

const RESPONSIVE_RULES: Partial<Record<TableResponsiveMode, readonly string[]>> = {
	stack: STACK_RULES,
	scroll: [
		'.owlat-table-scroll{overflow-x:auto!important;-webkit-overflow-scrolling:touch!important}',
	],
	'hide-columns': ['.owlat-hide-col{display:none!important}'],
};

const injectResponsiveCss = (mode: TableResponsiveMode, ctx: RenderContext): void => {
	for (const rule of RESPONSIVE_RULES[mode] ?? []) {
		if (!ctx.responsiveRules.includes(rule)) ctx.responsiveRules.push(rule);
	}
};

const classAttr = (classes: readonly (string | false | undefined)[]): string => {
	const present = classes.filter(Boolean);
	return present.length > 0 ? ` class="${present.join(' ')}"` : '';
};

/** Whether a cell with this background keeps it, and so its text colour, in dark mode. */
const ownBackground = (color: string | undefined): string | false =>
	!!color && color !== 'transparent' && OWN_BACKGROUND_CLASS;

/**
 * The grid column each cell starts in. A cell's position in its row is not its
 * column when a cell before it spans columns, or one above it spans rows.
 */
const gridColumns = (rows: readonly TableCell[][]): number[][] => {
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

/**
 * The column name inside a stacked cell. It is hidden inline, so it shows only
 * where the stacking rules apply; clients that ignore them show the header row.
 */
const stackLabel = (header: string | undefined): string =>
	header
		? `<span class="owlat-stack-label" style="display:none;mso-hide:all;font-weight:700">${escapeHtml(header)}</span>`
		: '';

export const renderTableContent = (content: TableBlockContent, ctx?: RenderContext): string => {
	const cellPadding = px(content.cellPadding, 8);
	const textAlign = escapeCss(content.textAlign || 'left');
	const borderColor = escapeCss(content.borderColor || '#e0e0e0');
	const borderStyle = `border:1px solid ${borderColor}`;
	const headerBg = escapeCss(content.headerBackgroundColor || '#f5f5f5');
	const headerColor = escapeCss(content.headerTextColor || '#333333');
	const stripedBg = escapeCss(content.stripeColor || '#fafafa');
	const columns = content.columns;
	const responsiveMode = content.responsiveMode || 'default';
	// Without a context there is no document style to hold the stacking rules.
	const stacks = responsiveMode === 'stack' && !!ctx;

	if (ctx) injectResponsiveCss(responsiveMode, ctx);

	const hidesColumn = (colIdx: number): boolean =>
		responsiveMode === 'hide-columns' && !!content.hideOnMobileColumns?.includes(colIdx);
	const hideClass = (colIdx: number) => hidesColumn(colIdx) && 'owlat-hide-col';
	const alignOf = (colIdx: number) => escapeCss(columns?.[colIdx]?.textAlign) || textAlign;
	const headerClasses = ownBackground(headerBg);
	const headerStyle = (colIdx: number) =>
		`${borderStyle};padding:${cellPadding}px;text-align:${alignOf(colIdx)};background-color:${headerBg};color:${headerColor};font-family:inherit;font-weight:700`;

	const captionHtml = content.captionText
		? `<caption style="text-align:left;caption-side:top;padding:0 0 8px 0;font-family:inherit;font-size:14px;color:#666">${escapeHtml(content.captionText)}</caption>`
		: '';

	let colgroupHtml = '';
	if (columns && columns.length > 0) {
		// A hidden column takes its <col> along, or the next column gets its width.
		const cols = columns
			.map((col, colIdx) => {
				const width = col.width ? ` width="${escapeAttr(col.width)}"` : '';
				return `<col${width}${classAttr([hideClass(colIdx)])} />`;
			})
			.join('');
		colgroupHtml = `<colgroup>${cols}</colgroup>`;
	}

	const headerCells = content.headers
		.map(
			(h, colIdx) =>
				`<th scope="col"${classAttr([hideClass(colIdx), headerClasses])} style="${headerStyle(colIdx)}">${escapeHtml(h)}</th>`
		)
		.join('');
	// nosemgrep -- headerCells already escapeHtml()'s each header's text; the rest is computed style markup. This module IS the HTML renderer.
	const headerRow = content.headers.length > 0 ? `<thead><tr>${headerCells}</tr></thead>` : '';

	const hasFooter = !!content.footerRow && content.footerRow.length > 0;
	const renderBody = <T>(
		rows: readonly T[][],
		renderCell: (cell: T, rowIdx: number, colIdx: number, striped: boolean) => string
	): string => {
		const dataRows = rows
			.map((row, rowIdx) => {
				const striped = !!content.striped && rowIdx % 2 === 1;
				const cells = row.map((cell, colIdx) => renderCell(cell, rowIdx, colIdx, striped)).join('');
				const gap = stacks && (hasFooter || rowIdx < rows.length - 1) && 'owlat-stack-gap';
				return `<tr${classAttr([gap])}>${cells}</tr>`;
			})
			.join('');
		return `<tbody>${dataRows}</tbody>`;
	};
	const stripeStyle = (striped: boolean) => (striped ? `background-color:${stripedBg};` : '');
	const stripeClass = (striped: boolean) => striped && ownBackground(stripedBg);

	let bodyHtml: string;
	if (content.cells && content.cells.length > 0) {
		const grid = gridColumns(content.cells);
		const hiddenColumns = [...new Set(content.hideOnMobileColumns ?? [])];
		bodyHtml = renderBody(content.cells, (cell, rowIdx, colIdx, striped) => {
			const align = escapeCss(cell.textAlign || columns?.[colIdx]?.textAlign || textAlign);
			const bg = cell.backgroundColor
				? `background-color:${escapeCss(cell.backgroundColor)};`
				: stripeStyle(striped);
			const fontWeight = px(cell.fontWeight, 0);
			const fw = fontWeight ? `font-weight:${fontWeight};` : '';
			const colSpanN = px(cell.colSpan, 0);
			const rowSpanN = px(cell.rowSpan, 0);
			const colSpan = colSpanN > 1 ? ` colspan="${colSpanN}"` : '';
			const rowSpan = rowSpanN > 1 ? ` rowspan="${rowSpanN}"` : '';
			const column = grid[rowIdx]![colIdx]!;
			const spanned = Math.max(colSpanN, 1);
			// A merged cell stays while any column under it does.
			const hidden =
				responsiveMode === 'hide-columns' &&
				hiddenColumns.filter((c) => c >= column && c < column + spanned).length >= spanned;
			const classes = classAttr([
				hidden && 'owlat-hide-col',
				stacks && colIdx === 0 && 'owlat-stack-first',
				cell.backgroundColor ? ownBackground(cell.backgroundColor) : stripeClass(striped),
			]);
			// A merged cell belongs to several columns, so no single name fits it.
			const label = stacks && spanned === 1 ? stackLabel(content.headers[column]) : '';
			return `<td${colSpan}${rowSpan}${classes} style="${borderStyle};padding:${cellPadding}px;text-align:${align};${bg}${fw}font-family:inherit">${label}${escapeHtml(cell.content)}</td>`;
		});
	} else {
		bodyHtml = renderBody(content.rows, (cell, _rowIdx, colIdx, striped) => {
			const classes = classAttr([
				hideClass(colIdx),
				stacks && colIdx === 0 && 'owlat-stack-first',
				stripeClass(striped),
			]);
			const label = stacks ? stackLabel(content.headers[colIdx]) : '';
			return `<td${classes} style="${borderStyle};padding:${cellPadding}px;text-align:${alignOf(colIdx)};${stripeStyle(striped)}font-family:inherit">${label}${escapeHtml(cell)}</td>`;
		});
	}

	let footerHtml = '';
	if (content.footerRow && hasFooter) {
		// An empty footer cell only fills the grid, so a stacked footer skips it.
		const firstFilled = content.footerRow.findIndex((cell) => cell !== '');
		const footerCells = content.footerRow
			.map((cell, colIdx) => {
				const classes = classAttr([
					hideClass(colIdx),
					stacks && colIdx === firstFilled && 'owlat-stack-first',
					stacks && cell === '' && 'owlat-stack-empty',
					headerClasses,
				]);
				// The first cell names the footer row ("Total"), not a value of its column.
				const label = stacks && colIdx > 0 ? stackLabel(content.headers[colIdx]) : '';
				return `<td${classes} style="${headerStyle(colIdx)}">${label}${escapeHtml(cell)}</td>`;
			})
			.join('');
		footerHtml = `<tfoot><tr>${footerCells}</tr></tfoot>`;
	}

	// No role="presentation" here, unlike on layout tables: it would keep screen
	// readers from announcing the rows and column headers.
	const tableHtml = `<table width="100%" cellpadding="0" cellspacing="0" border="0"${classAttr(['owlat-data-table', stacks && STACK_CLASS])} style="border-collapse:collapse;${borderStyle}">${captionHtml}${colgroupHtml}${headerRow}${bodyHtml}${footerHtml}</table>`;

	if (responsiveMode === 'scroll') {
		return `<div class="owlat-table-scroll" style="width:100%">${tableHtml}</div>`;
	}
	return tableHtml;
};

export const tableModule: BlockModule<'table'> = {
	type: 'table',
	placements: ['root'] as readonly Placement[],

	html({ content, ctx }) {
		return renderTableContent(content, ctx);
	},

	amp({ content }) {
		// The table HTML is pure table markup (no <img>, no scripts) so it is
		// already AMP4Email-valid. We render without a RenderContext, which only
		// omits the responsive media-query rules (those have no AMP equivalent).
		return renderTableContent(content);
	},

	plaintext({ content }) {
		const lines: string[] = [];
		if (content.captionText) {
			lines.push(content.captionText);
			lines.push('');
		}
		if (content.headers.length > 0) {
			lines.push(content.headers.join(' | '));
			lines.push(content.headers.map(() => '---').join(' | '));
		}
		if (content.cells && content.cells.length > 0) {
			for (const row of content.cells) {
				lines.push(row.map((cell) => stripHtml(cell.content)).join(' | '));
			}
		} else {
			for (const row of content.rows) {
				lines.push(row.join(' | '));
			}
		}
		if (content.footerRow && content.footerRow.length > 0) {
			lines.push(content.footerRow.map(() => '---').join(' | '));
			lines.push(content.footerRow.join(' | '));
		}
		return lines.join('\n');
	},

	createDefault() {
		return {
			headers: ['Header 1', 'Header 2', 'Header 3'],
			rows: [
				['Cell 1', 'Cell 2', 'Cell 3'],
				['Cell 4', 'Cell 5', 'Cell 6'],
			],
			headerBackgroundColor: '#f5f5f5',
			headerTextColor: '#333333',
			borderColor: '#e0e0e0',
			striped: true,
			stripeColor: '#fafafa',
			cellPadding: 8,
			textAlign: 'left',
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Basic table rendering',
				description: 'HTML table with headers, rows, borders',
				support: fullSupport,
				fallback: 'N/A — tables are universally supported',
				owlatHandled: false,
				canIEmailSlug: 'html-table',
			},
			{
				feature: 'Mobile layout',
				description: 'Stacked rows, sideways scrolling or hidden columns on narrow screens',
				...mobileRules,
				fallback:
					'Outlook on Windows and Thunderbird keep the full table, so keep the column count low',
				owlatHandled: true,
			},
			{
				feature: 'Column span (colspan)',
				description: 'Merging table cells horizontally',
				support: fullSupport,
				fallback: 'N/A — universally supported',
				owlatHandled: false,
			},
			{
				feature: 'Row span (rowspan)',
				description: 'Merging table cells vertically',
				support: fullSupport,
				fallback: 'N/A — universally supported',
				owlatHandled: false,
			},
			{
				feature: 'Table caption',
				description: 'Accessible table caption element',
				support: fullSupport,
				fallback: 'N/A — universally supported',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'headers',
					check: isArray,
					code: 'TABLE_HEADERS_TYPE',
					message: 'headers must be an array',
				},
				{
					field: 'rows',
					check: isArray,
					code: 'TABLE_ROWS_TYPE',
					message: 'rows must be an array',
				},
				{
					field: 'headerBackgroundColor',
					check: isString,
					code: 'TABLE_HEADER_BG_TYPE',
					message: 'headerBackgroundColor must be a string',
				},
				{
					field: 'headerTextColor',
					check: isString,
					code: 'TABLE_HEADER_TEXT_TYPE',
					message: 'headerTextColor must be a string',
				},
				{
					field: 'borderColor',
					check: isString,
					code: 'TABLE_BORDER_COLOR_TYPE',
					message: 'borderColor must be a string',
				},
				{
					field: 'striped',
					check: isBoolean,
					code: 'TABLE_STRIPED_TYPE',
					message: 'striped must be a boolean',
				},
				{
					field: 'stripeColor',
					check: isString,
					code: 'TABLE_STRIPE_COLOR_TYPE',
					message: 'stripeColor must be a string',
				},
				{
					field: 'cellPadding',
					check: isNumber,
					code: 'TABLE_CELL_PADDING_TYPE',
					message: 'cellPadding must be a number',
				},
				{
					field: 'textAlign',
					check: (v) => isOneOf(v, TABLE_ALIGNS),
					code: 'TABLE_TEXT_ALIGN_INVALID',
					message: 'textAlign must be left, center, or right',
				},
			],
			block.id,
			'table',
			ctx.issues
		);

		// Semantic
		if (
			content.headers.length === 0 &&
			content.rows.length === 0 &&
			(!content.cells || content.cells.length === 0)
		) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'table',
				severity: 'error',
				code: 'TABLE_EMPTY',
				message: 'Table block has no headers and no rows',
			});
		}
		if (content.headers.length > 5) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'table',
				severity: 'warning',
				code: 'TABLE_MANY_COLUMNS',
				message: `Table has ${content.headers.length} columns — tables wider than 5 columns will clip or overflow on mobile devices`,
			});
		}
		if (ctx.options?.accessibilityAudit && !content.captionText) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'table',
				severity: 'info',
				code: 'A11Y_TABLE_NO_CAPTION',
				message: 'Table has no caption — consider adding captionText for screen readers',
			});
		}

		// Outlook
		if (content.responsiveMode === 'stack' || content.responsiveMode === 'scroll') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'table',
				severity: 'info',
				code: 'OUTLOOK_TABLE_RESPONSIVE',
				message: `Table responsive mode "${content.responsiveMode}" has no effect in Outlook — Outlook always renders the table at full width`,
			});
		}
	},
};
