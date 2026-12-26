import { isBrandHexColor } from '@owlat/shared/brandKit';
import { markLinks } from './helpers/linkTransform';
import { msoTableClose, msoTableOpen, openLayoutTable } from './outlook';
import { escapeCss } from './sanitize';
import { footerHtml, viewInBrowserHtml, type FooterContent } from './sendFooter';
import { getContrastRatio, hexToRgb } from './validators/registry';

/** What a section added to a rendered email takes from that email. */
export interface SendSectionLayout {
	/** The email's content width in px. */
	width: number;
	fontFamily: string;
	/** The page background. Anything but a hex colour is drawn on white. */
	backgroundColor: string;
}

/** Text contrast WCAG asks for at small sizes. */
const MIN_CONTRAST = 4.5;

/** `share` of black or white, whichever stands out more, mixed into `background`. */
const toneOn = (background: string, share: number): string => {
	const ink =
		getContrastRatio(background, '#000000') >= getContrastRatio(background, '#ffffff') ? 0 : 255;
	const mixed = hexToRgb(background)!.map((c) => Math.round(c + (ink - c) * share));
	return `#${mixed.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
};

/** The most muted text colour that is still readable on `background`. */
const mutedTextOn = (background: string): string => {
	const tones = [0.55, 0.7, 0.85].map((share) => toneOn(background, share));
	return (
		tones.find((c) => getContrastRatio(background, c) >= MIN_CONTRAST) ?? toneOn(background, 1)
	);
};

/**
 * A line of small centred text the send adds above or below a finished email:
 * the view-in-browser link and the unsubscribe footer. It is a sibling of the
 * email's own table, so it brings the page background, the content width and
 * the font along, none of which every client inherits from `<body>`. Spacing is
 * cell padding, the only kind Word follows.
 *
 * `body-bg` hands the section to the dark-mode rules in the email's head, which
 * recolour the page and its text together.
 */
export const renderSendSection = (
	layout: SendSectionLayout,
	style: { fontSize: number; padding: string; ruleAbove?: { spacing: number } },
	content: (textColor: string) => string
): string => {
	const background = isBrandHexColor(layout.backgroundColor) ? layout.backgroundColor : '#ffffff';
	const color = mutedTextOn(background);
	const { fontSize, padding, ruleAbove } = style;
	const spacing = ruleAbove ? ` style="padding-top:${ruleAbove.spacing}px"` : '';
	const rule = ruleAbove ? `border-top:1px solid ${toneOn(background, 0.12)};` : '';
	return `${openLayoutTable(` class="body-bg" style="background-color:${background}"`)}<tr><td align="center"${spacing}>${msoTableOpen(layout.width)}<div style="max-width:${layout.width}px;margin:0 auto">${openLayoutTable()}<tr><td align="center" style="${rule}padding:${padding};text-align:center;font-family:${escapeCss(layout.fontFamily)};font-size:${fontSize}px;line-height:1.5;color:${color}">${markLinks(content(color))}</td></tr></table></div>${msoTableClose()}</td></tr></table>`;
};

/** The view-in-browser line as it ends up above a campaign. */
export const renderViewInBrowserSection = (
	layout: SendSectionLayout,
	url: string,
	language: string | undefined
): string =>
	renderSendSection(layout, { fontSize: 11, padding: '8px 24px' }, (color) =>
		viewInBrowserHtml(url, language, color)
	);

/** The unsubscribe footer as it ends up below the email. */
export const renderFooterSection = (layout: SendSectionLayout, content: FooterContent): string =>
	renderSendSection(
		layout,
		{ fontSize: 12, padding: '16px 24px', ruleAbove: { spacing: 32 } },
		(color) => footerHtml(content, color)
	);
