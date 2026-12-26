/**
 * Block module: columns.
 *
 * Multi-column layout with mobile stacking, RTL ordering, optional gaps and
 * per-column styling (background, border, padding, background image). MSO
 * conditional comments give Outlook on Windows a `<table>` row and every other
 * client a row of inline-block / table-cell `<div>`s; neither sees the other's
 * tags, only the items inside.
 *
 * Children are dispatched via `args.walk` at the `column` placement so each
 * primitive renders its column-cell shell.
 */

import {
	fullSupport,
	isValidColumnWidths,
	MAX_COLUMN_COUNT,
	MIN_COLUMN_WIDTH_PERCENT,
	type ClientSupport,
} from '@owlat/shared';
import { itemToBlock, type BlockModule, type Placement } from '../_module';
import { toPercentNumber } from '../../helpers/dimensions';
import { OWN_BACKGROUND_CLASS, getColumnWidths, wrapNestedItem } from '../../helpers/table';
import {
	msoColumnsOpen,
	msoColumnCellOpen,
	msoColumnCellClose,
	msoColumnGap,
	msoColumnsClose,
	notMso,
} from '../../outlook';
import { escapeCss, escapeCssUrl } from '../../sanitize';
import { backgroundImageCss } from '../../helpers/inline-styles';
import { hasNestedBox, hasNestedPadding, px } from '../../helpers/padding';
import { nestedItemContentWidth } from '../../helpers/contentWidth';
import { layoutRow } from './geometry';
import { rowClassName, sideBySideRule, stackingSize, stackThreshold } from './stacking';
import {
	checkShape,
	isString,
	isBoolean,
	isNumber,
	isArray,
	isObject,
} from '../../helpers/validation';
import { nestedDarkSurface } from '../../nestedDarkSurface';
import { cssBackgroundImage, roundedCorners } from '../../helpers/clientSupport';

/**
 * What a block inherits at the root of the email. The row sets both to 0 to
 * close the space between inline-block columns, so each column restores them.
 */
const ROOT_TEXT = 'font-size:16px;line-height:normal;';

/** Columns measure their own row to stack, so only Outlook's table row does not. */
const stackingSupport: ClientSupport = { ...fullSupport, outlookDesktop: 'none' };

export const columnsModule: BlockModule<'columns'> = {
	type: 'columns',
	placements: ['root', 'container'] as readonly Placement[],

	isEmpty(content) {
		return content.columns.every((col) => col.length === 0);
	},

	html({ content, ctx, walk, width: outerWidth, placement }) {
		// Without a box of their own, nested columns stand flush in the container.
		const boxed = placement !== 'root' && (hasNestedBox(content) || hasNestedPadding(content));
		const width = boxed ? nestedItemContentWidth(content, outerWidth) : outerWidth;
		const widths = getColumnWidths(content.columnCount, content.ratio, content.columnWidths);
		const indices = Array.from({ length: content.columnCount }, (_, i) => i);
		const stacks = (colIdx: number): boolean =>
			content.columnStyles?.[colIdx]?.stackOnMobile ?? content.mobileStacking;

		// Stacked columns follow the source, so a reversed row is written last to
		// first and laid out against its direction, which cancels out on desktop.
		// Reordering in CSS needs flex properties that Gmail and Yahoo remove.
		const reversed =
			content.mobileStacking && content.mobileStackOrder === 'reverse' && indices.some(stacks);
		const direction = content.direction || ctx.direction;
		const rowDirection = reversed ? (direction === 'rtl' ? 'ltr' : 'rtl') : direction;
		const flipsDocument = rowDirection !== ctx.direction;
		const rowDirectionCss =
			flipsDocument || rowDirection === 'rtl' ? `direction:${rowDirection};` : '';
		const msoRowDirection = rowDirectionCss ? rowDirection : undefined;
		// The direction orders the columns; their text keeps the document's.
		const columnDirectionCss = flipsDocument ? `direction:${ctx.direction};` : '';
		const msoColumnDirection = flipsDocument ? ctx.direction : undefined;

		const leftToRight = direction === 'rtl' ? [...indices].reverse() : indices;
		const row = layoutRow(
			width,
			leftToRight.map((colIdx) => toPercentNumber(widths[colIdx] || '100%', 100)),
			px(content.columnGap, 0)
		);
		const useTableCell = !content.mobileStacking;
		const stackBelow = stackThreshold(width, ctx);

		const renderColumn = (colIdx: number): string => {
			const position = leftToRight.indexOf(colIdx);
			const geometry = row.columns[position]!;
			// The gap between inline-block columns is a percentage, so the row keeps
			// its proportions at any width. It lies on the side where the document's
			// lines end, so columns below each other start at the same edge.
			const gapSide = ctx.direction === 'rtl' ? 'left' : 'right';
			const isLast = position === (gapSide === 'left' ? 0 : leftToRight.length - 1);
			const gapMargin = row.gap && !isLast ? `margin-${gapSide}:${row.gapPercent};` : '';
			const colStyle = content.columnStyles?.[colIdx];

			const colBg = colStyle?.backgroundColor
				? `background-color:${escapeCss(colStyle.backgroundColor)};`
				: '';
			const colVAlign = escapeCss(colStyle?.verticalAlign || content.verticalAlign || 'top');
			const paddingTop = px(colStyle?.paddingTop, 0);
			const paddingRight = px(colStyle?.paddingRight, 0);
			const paddingBottom = px(colStyle?.paddingBottom, 0);
			const paddingLeft = px(colStyle?.paddingLeft, 0);
			const colPadding =
				paddingTop || paddingRight || paddingBottom || paddingLeft
					? `padding:${paddingTop}px ${paddingRight}px ${paddingBottom}px ${paddingLeft}px;`
					: '';

			const borderStyle = escapeCss(colStyle?.borderStyle ?? 'none');
			const borderWidth = borderStyle === 'none' ? 0 : Math.max(0, px(colStyle?.borderWidth, 0));
			const colBorder = borderWidth
				? `border:${borderWidth}px ${borderStyle} ${escapeCss(colStyle?.borderColor ?? '#000000')};`
				: '';
			const colRadius = px(colStyle?.borderRadius, 0);
			const colBorderRadius = colRadius ? `border-radius:${colRadius}px;` : '';
			const colBgImage = colStyle?.backgroundImage
				? backgroundImageCss(
						escapeCssUrl(colStyle.backgroundImage),
						colStyle.backgroundPosition || 'center',
						colStyle.backgroundSize || 'cover',
						'size-position'
					)
				: '';
			const box = `${colBg}${colBgImage}${colPadding}${colBorder}${colBorderRadius}`;
			const ownBackground = (colBg && colStyle?.backgroundColor !== 'transparent') || colBgImage;

			const itemWidth = Math.max(1, geometry.width - paddingLeft - paddingRight - 2 * borderWidth);
			const itemsHtml = (content.columns[colIdx] || [])
				.map((item) => walk(itemToBlock(item), itemWidth, 'column'))
				.join('');
			const rootText = itemsHtml ? ROOT_TEXT : '';
			const boxClasses = [
				ownBackground ? OWN_BACKGROUND_CLASS : '',
				...nestedDarkSurface(colStyle ?? {}, itemsHtml, ctx),
			].filter(Boolean);

			// Yahoo and others drop `box-sizing`, so an inline-block column holds
			// only its width. Padding or a border there would add to the width and
			// wrap the row, so the column's own box gets a div inside. Table-cell
			// columns count a cell's padding and border as part of its percentage,
			// so they keep the box, as tall as the row.
			const div = (classes: readonly string[], style: string): string => {
				const names = classes.filter(Boolean).join(' ');
				return `<div${names ? ` class="${names}"` : ''} style="${style}">`;
			};
			const stackClass = stacks(colIdx) ? 'owlat-col' : '';
			const size = useTableCell
				? `display:table-cell;width:${geometry.widthPercent};max-width:${geometry.width}px;`
				: `display:inline-block;${stacks(colIdx) ? stackingSize(geometry, stackBelow, row.besideGapPercent) : `width:${geometry.widthPercent};max-width:${geometry.width}px;`}${gapMargin}`;
			const column = `${size}vertical-align:${colVAlign};${columnDirectionCss}${rootText}`;
			const shells = useTableCell
				? [div([stackClass, ...boxClasses], column + box)]
				: [
						div([stackClass], column),
						box || boxClasses.length > 0 ? div(boxClasses, box) : '',
					].filter(Boolean);

			return [
				msoColumnCellOpen(
					geometry.width,
					colVAlign,
					`${rootText || 'font-size:0;line-height:0;'}${colBg}${colPadding}${colBorder}`,
					msoColumnDirection
				),
				notMso(shells.join('')),
				itemsHtml || '&nbsp;',
				notMso('</div>'.repeat(shells.length)),
				msoColumnCellClose(),
			].join('');
		};

		const renderGap = (before: number, after: number): string => {
			if (!row.gap) return '';
			if (!useTableCell) return msoColumnGap(row.gap);
			const hidden = stacks(before) || stacks(after) ? ' class="owlat-hide-mobile"' : '';
			return `${msoColumnGap(row.gap)}${notMso(`<div${hidden} style="display:table-cell;padding-left:${row.gap}px;"></div>`)}`;
		};

		const addResponsiveRule = (rule: string): void => {
			if (!ctx.responsiveRules.includes(rule)) ctx.responsiveRules.push(rule);
		};
		const wraps = !useTableCell && indices.some(stacks);
		if (wraps && row.gap) addResponsiveRule('.owlat-col{margin:0!important}');
		// `display:table-cell` columns need a table parent at full width; inside a
		// plain block the browser wraps them in an anonymous table that shrinks to
		// the content, and the percentage widths resolve against nothing. The
		// layout stays automatic so an unbreakable word widens its column instead
		// of running into the next one. A column that opts into stacking only
		// leaves the row when the row stops being a table on mobile. Collapsed
		// borders, which the row inherits from the table around it, would lie
		// half outside its width.
		let rowClass = '';
		if (useTableCell && indices.some(stacks)) {
			rowClass = ' class="owlat-cols-row"';
			addResponsiveRule('.owlat-cols-row{display:block!important}');
		}
		if (wraps) {
			rowClass = ` class="${rowClassName(stackBelow)}"`;
			const rule = sideBySideRule(stackBelow, ctx.breakpoint);
			if (!ctx.globalRules.includes(rule)) ctx.globalRules.push(rule);
		}
		const rowDisplay = useTableCell ? 'display:table;width:100%;border-collapse:separate;' : '';
		// A column that is alone on its line and does not fill it. Against the
		// document's direction that line would start at the wrong edge.
		const rowAlign =
			flipsDocument && wraps ? `text-align:${ctx.direction === 'rtl' ? 'right' : 'left'};` : '';

		const source = reversed ? [...indices].reverse() : indices;
		const inner = source
			.map((colIdx, i) => (i > 0 ? renderGap(source[i - 1]!, colIdx) : '') + renderColumn(colIdx))
			.join('');
		const columns = [
			msoColumnsOpen(width, msoRowDirection),
			notMso(
				`<div${rowClass} style="${rowDisplay}${rowDirectionCss}${rowAlign}font-size:0;line-height:0;">`
			),
			inner,
			notMso('</div>'),
			msoColumnsClose(),
		].join('');
		return boxed ? wrapNestedItem(content, columns) : columns;
	},

	plaintext({ content, walk }) {
		const parts: string[] = [];
		for (const column of content.columns) {
			for (const item of column) {
				const text = walk(itemToBlock(item));
				if (text) parts.push(text);
			}
		}
		return parts.join('\n');
	},

	createDefault() {
		return {
			columnCount: 2,
			ratio: 'equal',
			mobileStacking: true,
			columns: [[], []],
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Multi-column layout',
				description: 'Side-by-side column layout',
				support: fullSupport,
				fallback: 'Owlat uses MSO conditional tables for fixed column layout in Outlook',
				owlatHandled: true,
			},
			{
				feature: 'Background image on column',
				description: 'CSS background-image on individual columns',
				...cssBackgroundImage,
				fallback: 'Outlook on Windows shows the background color of the column instead',
				owlatHandled: false,
			},
			{
				feature: 'Mobile stacking',
				description: 'Columns stack vertically on mobile',
				support: stackingSupport,
				fallback: 'Outlook on Windows keeps the columns side by side',
				owlatHandled: false,
			},
			{
				feature: 'Column gap',
				description: 'Spacing between columns',
				support: fullSupport,
				fallback: 'Owlat gives Outlook a separate table cell for each gap',
				owlatHandled: true,
			},
			{
				feature: 'Column border-radius',
				description: 'Rounded corners on individual columns',
				...roundedCorners,
				fallback: 'Square corners in Outlook on Windows',
				owlatHandled: false,
			},
			{
				feature: 'Reverse mobile stacking',
				description: 'Columns stack last to first on mobile and keep their order on desktop',
				support: stackingSupport,
				fallback: 'Clients that do not stack the columns show them side by side in normal order',
				owlatHandled: true,
			},
			{
				feature: 'Non-stacking columns',
				description: 'Per-column opt-out from mobile stacking using table-cell display',
				support: fullSupport,
				fallback:
					'Clients that ignore media queries never stack the columns, which is the wanted layout',
				owlatHandled: true,
			},
			{
				feature: 'verticalAlign',
				description: 'Vertical alignment of column content',
				support: fullSupport,
				fallback: 'Owlat uses MSO valign attribute for Outlook vertical alignment',
				owlatHandled: true,
				canIEmailSlug: 'css-vertical-align',
			},
		],
		properties: [
			{
				property: 'mobileStacking',
				description: 'Columns stack vertically on mobile',
				support: stackingSupport,
				severity: 'info',
				recommendation:
					'Outlook on Windows always shows the columns side by side, and the Gmail app with a non-Google account keeps each stacked column at its desktop width. Design content to work in both layouts',
				owlatHandled: true,
			},
			{
				property: 'columnGap',
				description: 'Spacing between columns',
				support: fullSupport,
				severity: 'info',
				recommendation: 'The gap lies between the columns only, not at the outer edges of the row',
				owlatHandled: true,
			},
			{
				property: 'columnStyles.backgroundImage',
				description: 'Background image on individual columns',
				support: { ...fullSupport, outlookDesktop: 'none' },
				severity: 'warning',
				recommendation: 'Set a solid backgroundColor as fallback for Outlook on Windows',
				owlatHandled: false,
				degradationImpact: 'visual',
				fixes: [
					{
						action: 'set-fallback',
						property: 'columnStyles.backgroundColor',
						description: 'Set a solid background color as fallback for Outlook on Windows',
					},
				],
			},
			{
				property: 'columnStyles.borderRadius',
				description: 'Rounded corners on individual columns',
				support: { ...fullSupport, outlookDesktop: 'none' },
				severity: 'info',
				recommendation: 'Square corners in Outlook on Windows — acceptable for most designs',
				owlatHandled: false,
			},
			{
				property: 'mobileStackOrder',
				description: 'Reverse stacking order on mobile',
				support: stackingSupport,
				severity: 'info',
				recommendation:
					'Outlook on Windows never stacks, so it shows the desktop order. Screen readers follow the stacking order.',
				owlatHandled: true,
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		const ic = content as unknown as Record<string, unknown>;
		checkShape(
			ic,
			[
				{
					field: 'columnCount',
					check: (v) => isNumber(v) && Number.isInteger(v) && v >= 1 && v <= MAX_COLUMN_COUNT,
					code: 'COLUMNS_COUNT_INVALID',
					message: `columnCount must be a whole number from 1 to ${MAX_COLUMN_COUNT}`,
				},
				{
					field: 'ratio',
					check: isString,
					code: 'COLUMNS_RATIO_TYPE',
					message: 'ratio must be a string',
				},
				{
					field: 'mobileStacking',
					check: isBoolean,
					code: 'COLUMNS_STACKING_TYPE',
					message: 'mobileStacking must be a boolean',
				},
				{
					field: 'columns',
					check: isArray,
					code: 'COLUMNS_COLUMNS_TYPE',
					message: 'columns must be an array',
				},
			],
			block.id,
			'columns',
			ctx.issues
		);

		if (isArray(ic['columns'])) {
			for (let colIdx = 0; colIdx < (ic['columns'] as unknown[]).length; colIdx++) {
				const col = (ic['columns'] as unknown[])[colIdx];
				if (!isArray(col)) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'columns',
						severity: 'error',
						code: 'COLUMNS_COLUMN_NOT_ARRAY',
						message: `column ${colIdx} must be an array`,
					});
					continue;
				}
				for (let itemIdx = 0; itemIdx < col.length; itemIdx++) {
					const item = col[itemIdx];
					if (!isObject(item) || !isString(item['id']) || !isString(item['type'])) {
						ctx.issues.push({
							blockId: block.id,
							blockType: 'columns',
							severity: 'error',
							code: 'COLUMNS_ITEM_SHAPE',
							message: `column item ${colIdx}[${itemIdx}] must have id and type strings`,
						});
					}
				}
			}
		}

		// Custom widths the renderer would ignore: it falls back to the ratio
		// preset, so the row renders, but not at the widths that were set.
		if (
			ic['columnWidths'] !== undefined &&
			!isValidColumnWidths(ic['columnWidths'], ic['columnCount'])
		) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'columns',
				severity: 'warning',
				code: 'COLUMNS_WIDTHS_INVALID',
				message: `columnWidths must hold one whole percentage per column, each at least ${MIN_COLUMN_WIDTH_PERCENT}, summing to 100; the ratio preset is used instead`,
			});
		}

		// Semantic
		const allEmpty = content.columns.slice(0, content.columnCount).every((col) => col.length === 0);
		if (allEmpty) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'columns',
				severity: 'warning',
				code: 'COLUMNS_ALL_EMPTY',
				message: 'All columns are empty',
			});
		}

		// Outlook: column background images have no VML fallback
		if (content.columnStyles) {
			for (let i = 0; i < content.columnStyles.length; i++) {
				const colStyle = content.columnStyles[i];
				if (colStyle?.backgroundImage) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'columns',
						severity: 'warning',
						code: 'OUTLOOK_COLUMN_BG_IMAGE',
						message: `Column ${i + 1} has a background image — Outlook ignores CSS background-image on table cells. Set a solid backgroundColor as fallback.`,
					});
				}
			}
		}
	},
};
