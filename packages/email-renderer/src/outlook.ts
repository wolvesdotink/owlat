import { escapeAttr } from './sanitize';
import { px } from './helpers/padding';

/**
 * Office document settings XML for Outlook.
 */
export const getOfficeDocumentSettings = (): string => {
	return `<!--[if mso]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->`;
};

/**
 * Outlook fixed-width table wrapper (opening).
 */
export const msoTableOpen = (width: number): string => {
	return `<!--[if mso]><table width="${px(width, 0)}" cellpadding="0" cellspacing="0" border="0" role="presentation"><tr><td><![endif]-->`;
};

/**
 * Outlook fixed-width table wrapper (closing).
 */
export const msoTableClose = (): string => {
	return `<!--[if mso]></td></tr></table><![endif]-->`;
};

/**
 * Markup for every client except Outlook on Windows. The `<!-->` keeps the
 * content visible to clients that read the condition as an ordinary comment.
 */
export const notMso = (html: string): string => {
	return `<!--[if !mso]><!-->${html}<!--<![endif]-->`;
};

/**
 * Centres `html` in a box of `percent` of its parent. Outlook on Windows
 * ignores `max-width`, so it gets a table of `widthPx`.
 */
export const centredBox = (
	html: string,
	percent: number,
	widthPx: number,
	margin = 'margin:0 auto;'
): string =>
	[
		`<!--[if mso]><table width="${px(widthPx, 0)}" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->`,
		notMso(`<div style="max-width:${percent}%;${margin}">`),
		html,
		notMso('</div>'),
		msoTableClose(),
	].join('');

/** A conditional comment as the HTML parser ends it, or the bogus comment form of one. */
const CONDITIONAL_MARKUP = /<!--(?:\[if\b|<!\[endif\])[\s\S]*?-->|<!\[(?:if\b[^\]]*|endif)\]>/g;

/**
 * `html` without Outlook on Windows. Conditional comments do not nest: the
 * first `endif` inside would end the outer one. The other clients read those
 * inside as plain comments, so dropping them leaves what they show unchanged.
 */
export const omitFromOutlook = (html: string): string =>
	html && notMso(html.replace(CONDITIONAL_MARKUP, ''));

const dirAttr = (direction: 'ltr' | 'rtl' | undefined): string =>
	direction ? ` dir="${direction}"` : '';

/**
 * Outlook column table wrappers for multi-column layouts. The divs other
 * clients lay the columns out with go through `notMso`: a div between the
 * table's `<tr>` and `<td>` would leave Outlook with broken table markup.
 */
export const msoColumnsOpen = (totalWidth: number, direction?: 'ltr' | 'rtl'): string => {
	return `<!--[if mso]><table width="${px(totalWidth, 0)}" cellpadding="0" cellspacing="0" border="0" role="presentation"${dirAttr(direction)}><tr><![endif]-->`;
};

/** `style` holds already escaped declarations. */
export const msoColumnCellOpen = (
	widthPx: number,
	valign: string = 'top',
	style: string = '',
	direction?: 'ltr' | 'rtl'
): string => {
	const styleAttr = style ? ` style="${style}"` : '';
	return `<!--[if mso]><td width="${px(widthPx, 0)}" valign="${escapeAttr(valign)}"${dirAttr(direction)}${styleAttr}><![endif]-->`;
};

export const msoColumnCellClose = (): string => {
	return `<!--[if mso]></td><![endif]-->`;
};

/** An empty cell as wide as the gap between two columns. */
export const msoColumnGap = (widthPx: number): string => {
	return `<!--[if mso]><td width="${px(widthPx, 0)}" style="font-size:0;line-height:0">&nbsp;</td><![endif]-->`;
};

export const msoColumnsClose = (): string => {
	return `<!--[if mso]></tr></table><![endif]-->`;
};

/**
 * VML background image for Outlook (used in hero/container blocks).
 * Requires v: and o: XML namespaces on the <html> element.
 */
export const msoVmlBackground = (
	imageUrl: string,
	width: number,
	height: number,
	bgColor: string = '#ffffff'
): string => {
	return `<!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:${px(width, 0)}px;height:${px(height, 0)}px"><v:fill type="frame" src="${escapeAttr(imageUrl)}" color="${escapeAttr(bgColor)}" /><v:textbox inset="0,0,0,0" style="mso-fit-shape-to-text:true"><![endif]-->`;
};

export const msoVmlBackgroundClose = (): string => {
	return `<!--[if gte mso 9]></v:textbox></v:rect><![endif]-->`;
};
