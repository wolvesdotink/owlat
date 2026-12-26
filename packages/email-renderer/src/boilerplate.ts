import type { RenderContext, GmailAnnotations } from './types';
import { buildStyleBlocks } from './styles';
import {
	getOfficeDocumentSettings,
	msoTableOpen,
	msoTableClose,
	notMso,
	openLayoutTable,
} from './outlook';
import { outlookFontRules } from './helpers/outlookFonts';
import { escapeAttr, escapeCss, escapeHtml, isHttpsUrl } from './sanitize';
import { getPreheaderHtml } from './preheader';

/**
 * Generate font import links for web fonts. Outlook on Windows must not see
 * them: it loads no font from one, and shows text in a linked font in Times New
 * Roman.
 */
const getFontImports = (fontUrls: string[]): string => {
	const links = fontUrls
		.filter((url) => isHttpsUrl(url))
		.map((url) => {
			// Append &display=swap to Google Fonts URLs for explicit font-display behavior
			let finalUrl = url;
			if (url.includes('fonts.googleapis.com') && !url.includes('display=')) {
				finalUrl += (url.includes('?') ? '&' : '?') + 'display=swap';
			}
			return `<link href="${escapeAttr(finalUrl)}" rel="stylesheet" type="text/css">`;
		})
		.join('');
	return links && notMso(links);
};

/**
 * Dark mode meta tags for email clients that support them.
 * - color-scheme: whether this email supports both light and dark, or light only
 * - supported-color-schemes: Apple Mail / iOS specific
 */
const getDarkModeMeta = (ctx: RenderContext): string => {
	const schemes = ctx.isLightOnly ? 'light only' : 'light dark';
	return `<meta name="color-scheme" content="${schemes}"><meta name="supported-color-schemes" content="${schemes}">`;
};

/**
 * Generate Gmail Promotions tab JSON-LD annotations.
 * Enables rich cards in Gmail's Promotions tab with images, deals, promo codes.
 */
const getGmailAnnotations = (annotations: GmailAnnotations | undefined): string => {
	if (!annotations) return '';

	const jsonLd: Record<string, unknown> = {
		'@context': 'http://schema.org',
		'@type': 'PromotionCard',
	};

	if (annotations.description) {
		jsonLd['description'] = annotations.description;
	}

	if (annotations.image) {
		jsonLd['image'] = annotations.image;
	}

	if (annotations.logo) {
		jsonLd['logo'] = annotations.logo;
	}

	if (annotations.discountCode || annotations.dealDescription || annotations.availabilityEnds) {
		const offer: Record<string, unknown> = {
			'@type': 'Offer',
		};
		if (annotations.discountCode) {
			offer['discountCode'] = annotations.discountCode;
		}
		if (annotations.dealDescription) {
			offer['description'] = annotations.dealDescription;
		}
		if (annotations.availabilityEnds) {
			offer['availabilityEnds'] = annotations.availabilityEnds;
		}
		jsonLd['offers'] = offer;
	}

	// Serialize once with JSON.stringify (correct JSON escaping — no double
	// per-field escaping), then neutralize `<` so a user-controlled value can
	// never close the surrounding <script> element (`</script>` breakout XSS).
	// `<` is valid JSON and parses back to `<`, so consumers are unaffected.
	const serialized = JSON.stringify(jsonLd).replace(/</g, '\\u003c');
	return `<script type="application/ld+json">${serialized}</script>`;
};

/** ` lang="…"` for an element, or nothing when the language is unknown. */
export const getLanguageAttribute = (ctx: RenderContext): string =>
	ctx.lang ? ` lang="${escapeAttr(ctx.lang)}"` : '';

export const wrapDocument = (bodyContent: string, ctx: RenderContext): string => {
	const bgColor = escapeCss(
		ctx.darkMode ? (ctx.theme.darkModeBackgroundColor ?? '#121212') : ctx.theme.backgroundColor
	);
	const lang = getLanguageAttribute(ctx);
	// Both go on the content's wrapper as well as on `<html>`: a webmail that
	// shows the message inside its own page drops the `<html>` element.
	const dir = ctx.direction !== 'ltr' ? ` dir="${escapeAttr(ctx.direction)}"` : '';
	const titleTag = ctx.title ? `<title>${escapeHtml(ctx.title)}</title>` : '<title></title>';
	const fontImports = getFontImports(ctx.fontUrls);
	const preheader = getPreheaderHtml(ctx.preheaderText);
	const darkModeMeta = getDarkModeMeta(ctx);
	const styles = buildStyleBlocks(ctx);
	const outlookFonts = outlookFontRules(bodyContent, styles);
	const gmailJsonLd = getGmailAnnotations(ctx.gmailAnnotations);
	// Inherited by the whole email. Webmails drop `<body>`, and some the head's
	// copy of this reset, so the outermost table carries it.
	const textSizeAdjust = '-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%';

	return `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"${lang}${dir}><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta http-equiv="X-UA-Compatible" content="IE=edge">${darkModeMeta}${titleTag}${fontImports}${getOfficeDocumentSettings()}${outlookFonts}${styles}${gmailJsonLd}</head><body style="margin:0;padding:0;background-color:${bgColor}">${preheader}<center>${openLayoutTable(` class="body-bg" style="${textSizeAdjust};background-color:${bgColor}"`)}<tr><td align="center">${msoTableOpen(ctx.baseWidth)}<div class="owlat-wrap"${dir}${lang} style="max-width:${ctx.baseWidth}px;margin:0 auto">${bodyContent}</div>${msoTableClose()}</td></tr></table></center></body></html>`;
};
