/**
 * The button's shell for Outlook on Windows, whose Word engine drops padding on
 * an anchor.
 *
 * A VML shape needs a width and a height up front and clips a label that
 * outgrows them, while a table cell sizes itself to its content. So the shell is
 * a padded cell with square corners, except where the size is known and the
 * label is certain to fit on one line; only then is it a `v:roundrect`.
 *
 * The shell never holds the label's anchor. The caller writes one anchor outside
 * the conditional comments and both this shell and the regular one wrap it, so
 * the label exists once. Click tracking gives the shape's own `href` the same
 * address as that anchor's, so both must be written from the same link.
 */

import type { ButtonBlockContent, GradientBackground } from '@owlat/shared';
import { parseCssColor } from '@owlat/shared/cssColor';
import { px as toPx } from '../../helpers/padding';
import { escapeAttr, escapeCss } from '../../sanitize';

/** Font size of a button that sets none, at every placement. */
export const DEFAULT_BUTTON_FONT_SIZE = 16;

const TABLE_ATTRS = 'cellpadding="0" cellspacing="0" border="0" role="presentation"';

/** Opening and closing markup, each complete with its conditional comment. */
export interface OutlookShell {
	open: string;
	close: string;
}

const borderWidthOf = (content: ButtonBlockContent): number =>
	content.buttonBorderStyle === 'none' ? 0 : Math.max(0, toPx(content.buttonBorderWidth, 0));

/**
 * The button's outer width in Outlook in px, or `undefined` when it follows the
 * label. `availableWidth` is the width of the box the button sits in.
 *
 * Other clients add the padding and border to a px `buttonWidth`, because the
 * anchor that carries it is content-box, so the same sum is used here.
 */
export const outlookButtonWidth = (
	content: ButtonBlockContent,
	availableWidth: number
): number | undefined => {
	if (content.align === 'full') return Math.round(availableWidth);
	const match = /^\s*(\d+(?:\.\d+)?)(px|%)\s*$/i.exec(String(content.buttonWidth ?? ''));
	const value = Number(match?.[1]);
	if (!match || !(value > 0)) return undefined;
	if (match[2] === '%') return Math.round((availableWidth * value) / 100);
	return Math.round(value + 2 * toPx(content.paddingX, 24) + 2 * borderWidthOf(content));
};

/**
 * Whether the label is certain to stay on one line of `innerWidth` px. Each
 * character counts for at least its width in common fonts, so the answer errs
 * towards "no". A label with a placeholder has no known length before the send.
 */
const fitsOneLine = (
	content: ButtonBlockContent,
	fontSize: number,
	innerWidth: number
): boolean => {
	const label = String(content.text ?? '');
	if (label.includes('{{')) return false;
	const narrow =
		content.textTransform === 'uppercase' || content.textTransform === 'capitalize'
			? /[\d .,:;!'-]/
			: /[a-ln-vx-z\d .,:;!'-]/;
	const letterSpacing = Math.max(0, toPx(content.letterSpacing, 0));
	let width = 0;
	for (const char of label) width += (narrow.test(char) ? 0.7 : 1.1) * fontSize + letterSpacing;
	return width <= innerWidth;
};

const KEYWORD_ANGLES: Record<string, number> = {
	top: 0,
	'top right': 45,
	'right top': 45,
	right: 90,
	'bottom right': 135,
	'right bottom': 135,
	bottom: 180,
	'bottom left': 225,
	'left bottom': 225,
	left: 270,
	'top left': 315,
	'left top': 315,
};

/**
 * The VML fill angle for a CSS gradient direction. CSS counts clockwise and VML
 * counterclockwise, both from "towards the top".
 */
export const vmlGradientAngle = (direction: string | undefined): number => {
	const value = String(direction ?? '')
		.trim()
		.toLowerCase();
	const degrees = /^(-?\d+(?:\.\d+)?)deg$/.exec(value);
	const css = degrees
		? Number(degrees[1])
		: (KEYWORD_ANGLES[value.replace(/^to\s+/, '').replace(/\s+/g, ' ')] ?? 180);
	return Math.round((((360 - css) % 360) + 360) % 360) % 360;
};

/** Over a picture a transparent stop has no colour to show, so it takes the other end's. */
const vmlStop = (color: string, otherEnd: string): string => {
	const other = color === 'transparent' ? parseCssColor(otherEnd) : null;
	return other ? `rgba(${other.r},${other.g},${other.b},0)` : color;
};

const vmlGradientFill = (gradient: GradientBackground): string => {
	const stops = [...gradient.stops].sort((a, b) => a.position - b.position);
	const first = stops[0]!.color;
	const last = stops[stops.length - 1]!.color;
	return `<v:fill type="gradient" color="${escapeAttr(vmlStop(first, last))}" color2="${escapeAttr(vmlStop(last, first))}" angle="${vmlGradientAngle(gradient.direction)}" />`;
};

export interface OutlookShellOptions {
	/** The link, already transformed, sanitized and escaped for an attribute. */
	href: string;
	/** Width in px of the box the button sits in. */
	availableWidth: number;
	/** Font stack of a button that sets none. */
	fontFamily: string;
}

export const outlookButtonShell = (
	content: ButtonBlockContent,
	{ href, availableWidth, fontFamily }: OutlookShellOptions
): OutlookShell => {
	const paddingX = toPx(content.paddingX, 24);
	const paddingY = toPx(content.paddingY, 12);
	const fontSize = toPx(content.fontSize, DEFAULT_BUTTON_FONT_SIZE);
	const lineHeight = Math.round(fontSize * 1.2);
	const border = borderWidthOf(content);
	const borderColor = content.buttonBorderColor || '#000000';
	const width = outlookButtonWidth(content, availableWidth);
	const radius = Math.max(0, toPx(content.borderRadius, 0));
	const gradient =
		content.backgroundGradient && content.backgroundGradient.stops.length >= 2
			? content.backgroundGradient
			: undefined;

	const textStyle = `text-align:center;font-family:${escapeCss(content.fontFamily || fontFamily)};font-size:${fontSize}px;line-height:${lineHeight}px;mso-line-height-rule:exactly`;
	// An aligned table floats in Word; a cell's `align` positions the button
	// without taking it out of the flow.
	const align = content.align === 'full' ? 'center' : escapeAttr(content.align);
	const alignOpen = `<table width="100%" ${TABLE_ATTRS}><tr><td align="${align}">`;
	const alignClose = '</td></tr></table>';

	const needsShape = radius > 0 || gradient !== undefined;
	if (
		needsShape &&
		width !== undefined &&
		fitsOneLine(content, fontSize, width - 2 * paddingX - 2 * border)
	) {
		// The stroke is centred on the shape's edge, so half of it lies outside
		// the shape's own width and height on every side.
		const shapeWidth = width - border;
		const shapeHeight = lineHeight + 2 * paddingY + border;
		// `arcsize` is a share of the shorter side; half of it is a full round.
		const arcsize = Math.min(50, Math.round((radius / Math.min(shapeWidth, shapeHeight)) * 100));
		const stroke =
			border > 0
				? ` strokeweight="${border}px" strokecolor="${escapeAttr(borderColor)}"`
				: ' stroked="false"';
		// VML has no transparent colour, so a see-through button is an unfilled shape.
		const fill =
			!gradient && (!content.backgroundColor || content.backgroundColor === 'transparent')
				? 'filled="false"'
				: `fillcolor="${escapeAttr(content.backgroundColor)}"`;
		return {
			open: `<!--[if mso]>${alignOpen}<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${href}" style="width:${shapeWidth}px;height:${shapeHeight}px;v-text-anchor:middle" arcsize="${arcsize}%" ${fill}${stroke}>${gradient ? vmlGradientFill(gradient) : ''}<w:anchorlock/><v:textbox inset="0,0,0,0"><center style="${textStyle}"><![endif]-->`,
			close: `<!--[if mso]></center></v:textbox></v:roundrect>${alignClose}<![endif]-->`,
		};
	}

	const widthAttr = width === undefined ? '' : ` width="${width}"`;
	// `writeEmailColors` turns it into the hex `bgcolor` needs. Anything it cannot
	// read would show as a wrong colour.
	const bgcolor = parseCssColor(content.backgroundColor ?? '')
		? ` bgcolor="${escapeAttr(content.backgroundColor)}"`
		: '';
	const borderStyle =
		border > 0
			? `;border:${border}px ${escapeCss(content.buttonBorderStyle || 'solid')} ${escapeCss(borderColor)}`
			: '';
	return {
		open: `<!--[if mso]>${alignOpen}<table${widthAttr} ${TABLE_ATTRS}><tr><td align="center" valign="middle"${bgcolor} style="background-color:${escapeCss(content.backgroundColor)};padding:${paddingY}px ${paddingX}px;mso-padding-alt:${paddingY}px ${paddingX}px;${textStyle}${borderStyle}"><![endif]-->`,
		close: `<!--[if mso]></td></tr></table>${alignClose}<![endif]-->`,
	};
};
