/**
 * Block module: button.
 *
 * One anchor inside two shells: a CSS-styled cell for most clients and the
 * padded cell or VML shape of `outlook.ts` for Outlook on Windows.
 */

import { fullSupport, type ButtonBlockContent } from '@owlat/shared';
import { DEFAULT_EMAIL_BASE_WIDTH, DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import type { BlockModule, Placement } from '../_module';
import { nestedItemContentWidth } from '../../helpers/contentWidth';
import { gradientFallbackColor, gradientToCss } from '../../helpers/gradient';
import { wrapNestedItem } from '../../helpers/table';
import { getSectionBackground, px as toPx } from '../../helpers/padding';
import { DEFAULT_BUTTON_FONT_SIZE, outlookButtonShell } from './outlook';
import { escapeAttr, escapeCss, escapeHtml, sanitizeUrl } from '../../sanitize';
import { transformUrl } from '../../helpers/linkTransform';
import {
	checkShape,
	checkGradientStopLimit,
	isString,
	isNumber,
	isOneOf,
} from '../../helpers/validation';
import { getContrastRatio } from '../../validators/registry';
import { roundedCorners } from '../../helpers/clientSupport';

const ALIGNS_FULL = ['left', 'center', 'right', 'full'] as const;

export interface ButtonRenderOptions {
	/** Width in px of the box the button sits in; sizes it in Outlook. */
	availableWidth?: number;
	/** Font stack of a button that sets none. */
	fontFamily?: string;
	/** What shows through a see-through gradient. */
	pageColor?: string;
}

/** The button with a solid colour under its gradient, unless the author set one. */
const withFill = (content: ButtonBlockContent, pageColor?: string): ButtonBlockContent => {
	if (getSectionBackground(content)) return content;
	const fallback = gradientFallbackColor(
		content.backgroundGradient,
		[content.textColor],
		pageColor
	);
	return fallback ? { ...content, backgroundColor: fallback } : content;
};

/**
 * Render the button inner HTML (the anchor in its Outlook and regular shells).
 * Returned at root placement directly; at column/container placement the
 * Walker-style wrap is added by the module's `html()` below.
 *
 * Exported because the XSS regression suite asserts on the inner output.
 */
export const renderButtonContent = (
	authored: ButtonBlockContent,
	{
		availableWidth = DEFAULT_EMAIL_BASE_WIDTH,
		fontFamily: themeFont = DEFAULT_EMAIL_THEME.fontFamily,
		pageColor,
	}: ButtonRenderOptions = {}
): string => {
	const content = withFill(authored, pageColor);
	const tableAlign = content.align === 'full' ? 'center' : escapeAttr(content.align);
	// The anchor carries the horizontal padding, so a percentage on it would
	// pass its cell by twice that padding. Where the table has the width, a
	// block fills the cell without one, `box-sizing` or not.
	const fillsCell =
		content.align === 'full' ||
		String(content.buttonWidth ?? '')
			.trim()
			.endsWith('%');
	const btnWidth =
		!fillsCell && content.buttonWidth ? `width:${escapeCss(content.buttonWidth)};` : '';
	const displayStyle = fillsCell ? 'display:block;' : 'display:inline-block;';
	const fontSize = toPx(content.fontSize, DEFAULT_BUTTON_FONT_SIZE);
	const fontFamily = escapeCss(content.fontFamily || themeFont);
	const fontWeight = toPx(content.fontWeight, 400);
	const paddingX = toPx(content.paddingX, 24);
	const paddingY = toPx(content.paddingY, 12);
	const buttonBorderWidth = toPx(content.buttonBorderWidth, 0);

	const tdStyles: string[] = [
		`background-color:${escapeCss(content.backgroundColor)}`,
		`border-radius:${toPx(content.borderRadius, 0)}px`,
		'text-align:center',
		// A columns row sets `line-height:0`, which the cell would inherit.
		`font-size:${DEFAULT_BUTTON_FONT_SIZE}px`,
		'line-height:normal',
	];

	if (content.backgroundGradient && content.backgroundGradient.stops.length >= 2) {
		tdStyles.push(`background:${escapeCss(gradientToCss(content.backgroundGradient))}`);
	}

	if (buttonBorderWidth > 0 && content.buttonBorderStyle !== 'none') {
		tdStyles.push(
			`border:${buttonBorderWidth}px ${escapeCss(content.buttonBorderStyle || 'solid')} ${escapeCss(content.buttonBorderColor || '#000000')}`
		);
	}

	const linkStyles: string[] = [
		displayStyle,
		btnWidth,
		`color:${escapeCss(content.textColor)}`,
		`padding:${paddingY}px ${paddingX}px`,
		// The Outlook shell already pads the label.
		'mso-padding-alt:0px',
		'text-decoration:none',
		`font-size:${fontSize}px`,
		'line-height:normal',
		`font-family:${fontFamily}`,
		`font-weight:${fontWeight}`,
	];

	const letterSpacing = toPx(content.letterSpacing, 0);
	if (letterSpacing) linkStyles.push(`letter-spacing:${letterSpacing}px`);
	if (content.textTransform && content.textTransform !== 'none')
		linkStyles.push(`text-transform:${escapeCss(content.textTransform)}`);

	const linkStyleStr = linkStyles.filter(Boolean).join(';');
	// `owlat-button` keeps the label out of the dark-mode link colour, since
	// the label sits on the button's own fill.
	const target = escapeAttr(content.target || '_blank');

	const notMsoStart = '<!--[if !mso]><!-->';
	const notMsoEnd = '<!--<![endif]-->';

	const tableWidth =
		content.align === 'full'
			? ' width="100%"'
			: content.buttonWidth
				? ` width="${escapeAttr(content.buttonWidth)}"`
				: '';
	const safeUrl = escapeAttr(sanitizeUrl(content.url));
	const relAttr = target === '_blank' ? ' rel="noopener noreferrer"' : '';
	const outlook = outlookButtonShell(content, {
		href: safeUrl,
		availableWidth,
		fontFamily: themeFont,
	});
	return `${outlook.open}${notMsoStart}<table cellpadding="0" cellspacing="0" border="0" role="presentation" align="${tableAlign}"${tableWidth}><tr><td style="${tdStyles.join(';')}">${notMsoEnd}<a href="${safeUrl}" target="${target}"${relAttr} class="owlat-button" style="${linkStyleStr}">${escapeHtml(content.text)}</a>${notMsoStart}</td></tr></table>${notMsoEnd}${outlook.close}`;
};

export const buttonModule: BlockModule<'button'> = {
	type: 'button',
	placements: ['root', 'column', 'container'] as readonly Placement[],

	layout(content) {
		// `content.backgroundColor` is the button's fill, not the section's. The
		// section background comes from a separate `blockBackgroundColor` field
		// so users can frame the button with a contrasting band. All three
		// overrides must be EXPLICIT ('' / 0, never omitted): the button's own
		// backgroundColor / backgroundGradient / borderRadius would otherwise
		// fall through to the Walker's content-derived defaults and paint the
		// full-width section wrapper as one giant button-colored band.
		const bg = content.blockBackgroundColor;
		return {
			background: bg && bg !== 'transparent' ? bg : '',
			gradient: '',
			borderRadius: 0,
		};
	},

	applyTheme(content, theme) {
		if (!theme.buttonDefaults) return content;
		const d = theme.buttonDefaults;
		return {
			...content,
			backgroundColor: content.backgroundColor || d.backgroundColor || content.backgroundColor,
			textColor: content.textColor || d.textColor || content.textColor,
			borderRadius: content.borderRadius ?? d.borderRadius ?? content.borderRadius,
			fontSize: content.fontSize ?? d.fontSize,
			fontFamily: content.fontFamily ?? d.fontFamily,
			fontWeight: content.fontWeight ?? d.fontWeight,
			paddingX: content.paddingX ?? d.paddingX ?? content.paddingX,
			paddingY: content.paddingY ?? d.paddingY ?? content.paddingY,
		};
	},

	html({ block, content, ctx, placement, width }) {
		const transformed = ctx.linkTransform
			? { ...content, url: transformUrl(content.url, 'button', block.id, ctx) }
			: content;
		const inner = renderButtonContent(transformed, {
			availableWidth: placement === 'root' ? width : nestedItemContentWidth(content, width),
			fontFamily: ctx.theme.fontFamily,
			pageColor: ctx.theme.backgroundColor,
		});
		if (placement === 'root') return inner;
		const layout = buttonModule.layout!(content);
		return wrapNestedItem(content, inner, {
			background: layout.background,
			borderRadius: layout.borderRadius,
		});
	},

	plaintext({ content }) {
		return `[${content.text}] ${content.url}`;
	},

	amp({ content }) {
		const href = sanitizeUrl(content.url);
		return `<div style="text-align:${content.align === 'full' ? 'center' : escapeAttr(content.align)}"><a href="${escapeAttr(href)}" class="owlat-btn" style="background-color:${escapeAttr(content.backgroundColor)};color:${escapeAttr(content.textColor)};border-radius:${toPx(content.borderRadius, 0)}px;font-size:${toPx(content.fontSize, 16)}px">${escapeHtml(content.text)}</a></div>`;
	},

	createDefault(theme) {
		return {
			text: 'Click here',
			url: 'https://',
			backgroundColor: theme.primaryColor ?? '#000000',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 8,
			paddingX: 24,
			paddingY: 12,
		};
	},

	compatibility: {
		features: [
			{
				feature: 'border-radius',
				description: 'Rounded corners on buttons',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				canIEmailSlug: 'css-border-radius',
				canIEmailDifferences: {
					...roundedCorners.canIEmailDifferences,
					outlookDesktop: 'Owlat draws some buttons as a VML shape',
				},
				fallback:
					'Outlook on Windows rounds a full-width button or one with a set width, when its label has no variable and fits on one line. Other buttons get square corners there.',
				owlatHandled: true,
			},
			{
				feature: 'Background color',
				description: 'Button background color',
				support: fullSupport,
				fallback: 'Owlat fills a table cell or a VML shape in Outlook',
				owlatHandled: true,
				canIEmailSlug: 'css-background-color',
			},
			{
				feature: 'Button border',
				description: 'Border on button element',
				support: fullSupport,
				canIEmailSlug: 'css-border',
				canIEmailDifferences: {
					outlookDesktop: 'Owlat draws the border where Word follows it',
				},
				fallback: 'Owlat draws the border on a table cell or a VML shape in Outlook',
				owlatHandled: true,
			},
			{
				feature: 'Full-width mode',
				description: 'Button stretches to full container width',
				support: fullSupport,
				fallback: 'Owlat sets the available width in pixels for Outlook',
				owlatHandled: true,
			},
			{
				feature: 'Explicit button width',
				description: 'Custom width on buttons (px or %)',
				support: fullSupport,
				fallback: 'Owlat converts a percentage to pixels for Outlook',
				owlatHandled: true,
			},
			{
				feature: 'letter-spacing',
				description: 'Letter spacing on button text',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				fallback: 'Outlook on Windows may space the letters differently',
				owlatHandled: false,
				canIEmailSlug: 'css-letter-spacing',
			},
			{
				feature: 'Gradient background',
				description: 'Gradient background on button',
				support: {
					...fullSupport,
					gmailApp: 'partial',
					outlookDesktop: 'partial',
					outlook365: 'none',
					outlookNew: 'none',
					outlookMac: 'none',
					yahooMail: 'none',
					samsungMail: 'partial',
				},
				canIEmailSlug: 'css-linear-gradient',
				canIEmailDifferences: {
					outlookDesktop: 'Owlat draws some buttons as a VML shape',
				},
				fallback:
					'The solid background color. Outlook on Windows draws the first and last color on a full-width button or one with a set width, when its label has no variable and fits on one line.',
				owlatHandled: false,
			},
		],
		properties: [
			{
				property: 'borderRadius',
				description: 'Rounded corners on buttons',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				severity: 'info',
				recommendation:
					'For rounded corners in Outlook on Windows, make the button full width or set a width, and use a label without variables that fits on one line',
				owlatHandled: true,
			},
			{
				property: 'buttonWidth',
				description: 'Explicit button width (px or %)',
				support: fullSupport,
				severity: 'info',
				recommendation: 'Pixel and percentage widths both work, including in Outlook',
				owlatHandled: true,
			},
			{
				property: 'letterSpacing',
				description: 'Letter spacing on button text',
				support: { ...fullSupport, outlookDesktop: 'partial' },
				severity: 'info',
				recommendation: 'Outlook on Windows may space the letters differently',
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
					field: 'text',
					check: isString,
					code: 'BUTTON_TEXT_TYPE',
					message: 'text must be a string',
				},
				{ field: 'url', check: isString, code: 'BUTTON_URL_TYPE', message: 'url must be a string' },
				{
					field: 'backgroundColor',
					check: isString,
					code: 'BUTTON_BG_TYPE',
					message: 'backgroundColor must be a string',
				},
				{
					field: 'textColor',
					check: isString,
					code: 'BUTTON_TEXTCOLOR_TYPE',
					message: 'textColor must be a string',
				},
				{
					field: 'align',
					check: (v) => isOneOf(v, ALIGNS_FULL),
					code: 'BUTTON_ALIGN_INVALID',
					message: 'align must be left, center, right, or full',
				},
				{
					field: 'borderRadius',
					check: isNumber,
					code: 'BUTTON_BORDER_RADIUS_TYPE',
					message: 'borderRadius must be a number',
				},
				{
					field: 'paddingX',
					check: isNumber,
					code: 'BUTTON_PADDING_X_TYPE',
					message: 'paddingX must be a number',
				},
				{
					field: 'paddingY',
					check: isNumber,
					code: 'BUTTON_PADDING_Y_TYPE',
					message: 'paddingY must be a number',
				},
			],
			block.id,
			'button',
			ctx.issues
		);

		// Semantic
		if (!content.url || content.url.trim() === '' || content.url === '#') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'button',
				severity: 'error',
				code: 'BUTTON_NO_URL',
				message: 'Button block has no valid URL',
			});
		}
		if (!content.text || content.text.trim() === '') {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'button',
				severity: 'warning',
				code: 'BUTTON_NO_TEXT',
				message: 'Button block has no text',
			});
		}

		// Accessibility (audit mode)
		if (ctx.options?.accessibilityAudit && content.backgroundColor && content.textColor) {
			const contrast = getContrastRatio(content.backgroundColor, content.textColor);
			if (contrast < 4.5) {
				ctx.issues.push({
					blockId: block.id,
					blockType: 'button',
					severity: 'warning',
					code: 'A11Y_LOW_CONTRAST',
					message: `Button text contrast ratio (${contrast.toFixed(1)}:1) is below WCAG AA minimum of 4.5:1`,
				});
			}
		}

		// Outlook
		if (content.backgroundGradient) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'button',
				severity: 'warning',
				code: 'OUTLOOK_GRADIENT_BUTTON',
				message:
					'Button has a gradient background — Outlook on Windows shows it only on a full-width button or one with a set width, when the label has no variable and fits on one line. Other buttons show a solid color.',
			});
			checkGradientStopLimit(content.backgroundGradient, block.id, 'button', ctx.issues);
		}
	},
};
