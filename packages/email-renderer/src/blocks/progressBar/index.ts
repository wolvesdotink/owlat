/**
 * Block module: progressBar.
 *
 * Single-row, two-cell table where the filled portion is one td and the
 * remaining track is the next. WebKit's anonymous line-box bug means a nested
 * table inside a td doubles in height, so we lay the bar out flat instead.
 */

import {
	fullSupport,
	type CommonBlockProperties,
	type ProgressBarBlockContent,
} from '@owlat/shared';
import { WHITE, composite, contrastRatio, parseCssColor } from '@owlat/shared/cssColor';
import type { BlockModule, Placement } from '../_module';
import { checkShape, isString, isNumber } from '../../helpers/validation';
import { getContrastRatio } from '../../validators/registry';
import { escapeCss } from '../../sanitize';
import { openLayoutTable } from '../../outlook';
import { px } from '../../helpers/padding';
import { ownBackground } from '../../helpers/table';
import { roundedCorners } from '../../helpers/clientSupport';

const DEFAULT_BAR_COLOR = '#4CAF50';
const AA_CONTRAST = 4.5;

/**
 * The colour of a label inside the bar: white where that is readable, black on
 * every paler bar. One of the two always reaches the contrast WCAG AA asks for.
 */
export const progressLabelColor = (barColor: string | undefined): string => {
	const bar = parseCssColor(barColor || DEFAULT_BAR_COLOR);
	return !bar || contrastRatio(WHITE, composite(bar, WHITE)) >= AA_CONTRAST ? '#ffffff' : '#000000';
};

const renderProgressBarContent = (content: ProgressBarBlockContent, isRtl: boolean): string => {
	const maxValue = px(content.maxValue, 100);
	const percentage = Math.min(100, Math.max(0, (px(content.value, 0) / maxValue) * 100)) || 0;
	const rounded = Math.round(percentage);
	const height = px(content.height, 0) || 20;
	const barColor = escapeCss(content.barColor || DEFAULT_BAR_COLOR);
	const trackColor = escapeCss(content.trackColor || '#e0e0e0');
	const borderRadius = px(content.borderRadius, 0);

	const showLabel = content.showLabel ?? false;
	const labelPosition = content.labelPosition || 'right';
	const labelColor = escapeCss(content.labelColor || '#333333');
	const labelFontSize = px(content.labelFontSize, 14);
	const labelText = `${rounded}%`;

	const cellBase = `height:${height}px;font-size:0;line-height:0;padding:0;margin:0;`;
	const heightAttr = ` height="${height}"`;

	const rFull = borderRadius > 0 ? `border-radius:${borderRadius}px;` : '';
	const rLeft = borderRadius > 0 ? `border-radius:${borderRadius}px 0 0 ${borderRadius}px;` : '';
	const rRight = borderRadius > 0 ? `border-radius:0 ${borderRadius}px ${borderRadius}px 0;` : '';

	let barRadius: string;
	let trackRadius: string;
	if (rounded >= 100) {
		barRadius = rFull;
		trackRadius = '';
	} else if (rounded <= 0) {
		barRadius = '';
		trackRadius = rFull;
	} else {
		// The bar's cell comes first, so a right-to-left table puts it on the right.
		barRadius = isRtl ? rRight : rLeft;
		trackRadius = isRtl ? rLeft : rRight;
	}

	const hasInsideLabel = showLabel && labelPosition === 'inside' && percentage > 15;
	const filler = '&#8203;';
	const { darkTextColor } = content as CommonBlockProperties;
	const ownBar = hasInsideLabel && !darkTextColor && ownBackground(barColor);
	const barClass = ownBar ? ` class="${ownBar}"` : '';

	const barContent = hasInsideLabel
		? `<span style="color:${progressLabelColor(content.barColor)};font-size:${Math.min(labelFontSize, height - 4)}px;line-height:${height}px;padding:0 8px;font-family:inherit">${labelText}</span>`
		: filler;

	let barCells: string;
	if (rounded >= 100) {
		barCells = `<td${heightAttr}${barClass} style="${cellBase}${barRadius}background-color:${barColor};width:100%">${barContent}</td>`;
	} else if (rounded <= 0) {
		barCells = `<td${heightAttr} style="${cellBase}${trackRadius}background-color:${trackColor};width:100%">${filler}</td>`;
	} else {
		barCells = `<td${heightAttr}${barClass} style="${cellBase}${barRadius}background-color:${barColor};width:${rounded}%">${barContent}</td><td${heightAttr} style="${cellBase}${trackRadius}background-color:${trackColor};width:${100 - rounded}%">${filler}</td>`;
	}

	const barHtml = `${openLayoutTable(' style="border-collapse:collapse"')}<tr>${barCells}</tr></table>`;

	if (showLabel && labelPosition === 'right') {
		const labelSide = isRtl ? 'padding:0 8px 0 0' : 'padding:0 0 0 8px';
		const labelAlign = isRtl ? 'left' : 'right';
		return `${openLayoutTable()}<tr><td style="padding:0;vertical-align:middle">${barHtml}</td><td style="width:50px;${labelSide};vertical-align:middle;text-align:${labelAlign};font-size:${labelFontSize}px;color:${labelColor};font-family:inherit;white-space:nowrap">${labelText}</td></tr></table>`;
	}

	return barHtml;
};

export const progressBarModule: BlockModule<'progressBar'> = {
	type: 'progressBar',
	placements: ['root'] as readonly Placement[],

	html({ content, ctx }) {
		return renderProgressBarContent(content, ctx.direction === 'rtl');
	},

	plaintext({ content }) {
		const maxValue = content.maxValue ?? 100;
		const percentage = Math.min(100, Math.max(0, Math.round((content.value / maxValue) * 100)));
		return `[Progress: ${percentage}%]`;
	},

	createDefault(theme) {
		return {
			value: 50,
			barColor: theme.primaryColor ?? '#000000',
			trackColor: '#e0e0e0',
			height: 20,
			borderRadius: 10,
			showLabel: true,
			labelPosition: 'right',
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Table-based progress bar',
				description: 'Progress bar rendered using nested tables with percentage widths',
				support: fullSupport,
				fallback: 'Progress bar rendered using nested tables',
				owlatHandled: true,
				canIEmailSlug: 'html-table',
			},
			{
				feature: 'Border radius on bar',
				description: 'Rounded ends on the progress bar',
				...roundedCorners,
				fallback: 'Square ends in Outlook on Windows',
				owlatHandled: false,
			},
		],
		properties: [
			{
				property: 'labelPosition',
				description: 'Label position (inside or right)',
				support: fullSupport,
				severity: 'info',
				recommendation:
					'Inside labels may clip on very narrow bars (< 30px height). Use right position for small bars.',
				owlatHandled: false,
				degradationImpact: 'visual',
				fixes: [
					{
						action: 'replace-value',
						property: 'labelPosition',
						suggestedValue: 'right',
						description: 'Move label outside the bar to prevent clipping',
					},
				],
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'value',
					check: isNumber,
					code: 'PROGRESS_VALUE_TYPE',
					message: 'value must be a number',
				},
				{
					field: 'barColor',
					check: isString,
					code: 'PROGRESS_BAR_COLOR_TYPE',
					message: 'barColor must be a string',
				},
				{
					field: 'trackColor',
					check: isString,
					code: 'PROGRESS_TRACK_COLOR_TYPE',
					message: 'trackColor must be a string',
				},
				{
					field: 'height',
					check: isNumber,
					code: 'PROGRESS_HEIGHT_TYPE',
					message: 'height must be a number',
				},
			],
			block.id,
			'progressBar',
			ctx.issues
		);

		// Semantic
		const maxValue = content.maxValue ?? 100;
		if (content.value < 0 || content.value > maxValue) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'progressBar',
				severity: 'warning',
				code: 'PROGRESS_OUT_OF_RANGE',
				message: `Progress value (${content.value}) is outside expected range 0-${maxValue}`,
			});
		}

		// Accessibility (audit mode)
		if (ctx.options?.accessibilityAudit && content.barColor && content.trackColor) {
			const contrast = getContrastRatio(content.barColor, content.trackColor);
			if (contrast < 3) {
				ctx.issues.push({
					blockId: block.id,
					blockType: 'progressBar',
					severity: 'warning',
					code: 'A11Y_PROGRESS_LOW_CONTRAST',
					message: `Progress bar/track contrast ratio (${contrast.toFixed(1)}:1) is below recommended 3:1`,
				});
			}
		}
	},
};
