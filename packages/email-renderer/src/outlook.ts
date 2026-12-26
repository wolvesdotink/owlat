import { escapeAttr } from './sanitize';
import { styleAttr } from './helpers/inline-styles';
import { px } from './helpers/padding';

/**
 * The opening tag of a table that only lays out its content, as wide as its
 * parent. Both parameters hold escaped attributes, each with its leading space;
 * `sizing` takes the place of the full width.
 */
export const openLayoutTable = (attributes = '', sizing = ' width="100%"'): string =>
	`<table${sizing} cellpadding="0" cellspacing="0" border="0" role="presentation"${attributes}>`;

/**
 * Markup for the clients `condition` names, by default Outlook on Windows alone.
 * Conditional comments do not nest, so `html` holds none.
 */
export const onlyMso = (html: string, condition = 'mso'): string =>
	`<!--[if ${condition}]>${html}<![endif]-->`;

/**
 * Office document settings XML for Outlook.
 */
export const getOfficeDocumentSettings = (): string => {
	return onlyMso(
		'<xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml>'
	);
};

/**
 * Outlook fixed-width table wrapper (opening).
 */
export const msoTableOpen = (width: number): string => {
	return onlyMso(`${openLayoutTable('', ` width="${px(width, 0)}"`)}<tr><td>`);
};

/**
 * Outlook fixed-width table wrapper (closing).
 */
export const msoTableClose = (): string => {
	return onlyMso('</td></tr></table>');
};

/**
 * Markup for every client except Outlook on Windows. The `<!-->` keeps the
 * content visible to clients that read the condition as an ordinary comment.
 * Form controls and images hidden with `display:none` belong in here: Word draws
 * the controls and ignores that declaration on images.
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
		onlyMso(
			`<table width="${px(widthPx, 0)}" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td>`
		),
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
	return onlyMso(`${openLayoutTable(dirAttr(direction), ` width="${px(totalWidth, 0)}"`)}<tr>`);
};

/** `style` holds already escaped declarations. */
export const msoColumnCellOpen = (
	widthPx: number,
	valign: string = 'top',
	style: string = '',
	direction?: 'ltr' | 'rtl'
): string => {
	return onlyMso(
		`<td width="${px(widthPx, 0)}" valign="${escapeAttr(valign)}"${dirAttr(direction)}${styleAttr([style])}>`
	);
};

export const msoColumnCellClose = (): string => {
	return onlyMso('</td>');
};

/** An empty cell as wide as the gap between two columns. */
export const msoColumnGap = (widthPx: number): string => {
	return onlyMso(`<td width="${px(widthPx, 0)}" style="font-size:0;line-height:0">&nbsp;</td>`);
};

export const msoColumnsClose = (): string => {
	return onlyMso('</tr></table>');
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
	return onlyMso(
		`<v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:${px(width, 0)}px;height:${px(height, 0)}px"><v:fill type="frame" src="${escapeAttr(imageUrl)}" color="${escapeAttr(bgColor)}" /><v:textbox inset="0,0,0,0" style="mso-fit-shape-to-text:true">`,
		'gte mso 9'
	);
};

export const msoVmlBackgroundClose = (): string => {
	return onlyMso('</v:textbox></v:rect>', 'gte mso 9');
};
