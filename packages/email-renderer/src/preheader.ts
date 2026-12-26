import { escapeHtml, htmlToPlainText } from '@owlat/shared/html';

/**
 * The hidden parts of the HTML: the preheader, which is the inbox preview line
 * at the top of the body, and the blocks only phones show. Kept in its own
 * module with no renderer imports, so the send path can strip them from the
 * HTML it turns into a text part without loading the renderer.
 */

const TEXT_OPEN =
	'<div style="display:none;font-size:1px;color:#ffffff;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;mso-hide:all">';
const PADDING_OPEN =
	'<div style="display:none;max-height:0;overflow:hidden" aria-hidden="true"><span style="font:0px/0 Arial">';
/** Zero-width and non-breaking spaces that fill the preview, so no body text leaks into it. */
const FILLER = '&#847; &zwnj; &nbsp; &#8199; &#65279; ';
const PADDING = `${PADDING_OPEN}${FILLER.repeat(30)}</span></div>`;

/**
 * Hidden preheader text, padded with zero-width spaces so email clients do not
 * pull body text into the preview after it. Empty text renders nothing.
 */
export function getPreheaderHtml(text: string): string {
	if (!text) return '';
	return `${TEXT_OPEN}${escapeHtml(text)}</div>${PADDING}`;
}

/**
 * The padding as any version of the renderer wrote it: stored and queued mail
 * keeps the styles it was rendered with, so they must not decide. No author can
 * write this, because the sanitizers drop `aria-hidden` and decode the filler.
 * Changing either one leaves the preheader of every older email unrecognized.
 */
const PADDING_RE = new RegExp(
	`<div[^<>]* aria-hidden="true"[^<>]*><span[^<>]*>(?:${FILLER})+</span></div>`
);
const PREHEADER_RE = new RegExp(`<div[^<>]*>([^<]*)</div>${PADDING_RE.source}`);

/**
 * The HTML without the preheader {@link getPreheaderHtml} wrote, personalized
 * or not. A text part derived from the HTML must not open with the preview
 * line and its padding: the preheader is an inbox device of the HTML part only.
 */
export function stripPreheaderHtml(html: string): string {
	return html.replace(PREHEADER_RE, '');
}

/**
 * The HTML without the filler behind the preheader. Unlike
 * {@link stripPreheaderHtml} it removes no text, so markup that imitates a
 * preheader cannot hide a line from someone who reviews the message.
 */
export function stripPreheaderPadding(html: string): string {
	return html.replace(PADDING_RE, '');
}

/** The preheader's own text as the HTML carries it (escaped), or undefined without one. */
export function preheaderTextHtml(html: string): string | undefined {
	return PREHEADER_RE.exec(html)?.[1];
}

/** Where the preheader and its padding end in the HTML, or undefined without one. */
export function preheaderEndIndex(html: string): number | undefined {
	const match = PREHEADER_RE.exec(html);
	return match ? match.index + match[0].length : undefined;
}

/** Longer than the preview any common inbox shows next to a subject. */
const PREVIEW_CHARS = 150;

/** A preheader holding the text `bodyHtml` opens with; empty for a body without text. */
export function openingTextPreheader(bodyHtml: string): string {
	// The text conversion joins neighbouring table cells, such as menu links.
	const html = bodyHtml.replace(/<\/t[dh]>/g, ' $&');
	const text = htmlToPlainText(html, { preserveBreaks: true }).replace(/\s+/g, ' ');
	// By code point, so the cut cannot split an emoji.
	return getPreheaderHtml([...text].slice(0, PREVIEW_CHARS).join(''));
}

/** How the element around a block that only phones show opens. */
export const MOBILE_ONLY_OPEN = '<div class="owlat-hide-desktop"';
const MOBILE_ONLY_START = `<!--[if !mso]><!-->${MOBILE_ONLY_OPEN}`;
const MOBILE_ONLY_END = '<!--<![endif]-->';

/**
 * The HTML without the blocks only phones show, which clients without media
 * queries hide. Such a block holds no conditional comment of its own, so the
 * first end mark is its own.
 */
export function withoutMobileOnlyHtml(html: string): string {
	const [before = '', ...blocks] = html.split(MOBILE_ONLY_START);
	return (
		before +
		blocks
			.map((block) => {
				const end = block.indexOf(MOBILE_ONLY_END);
				return end === -1 ? MOBILE_ONLY_START + block : block.slice(end + MOBILE_ONLY_END.length);
			})
			.join('')
	);
}

/**
 * The HTML with a preheader where it has none and a block only phones show is
 * in its opening text. An inbox builds the preview from the first text it
 * finds, hidden or not. Without other text there is nothing better to show.
 */
export function withVisiblePreview(html: string): string {
	if (preheaderTextHtml(html) !== undefined) return html;
	const visible = withoutMobileOnlyHtml(html);
	const bodyTag = visible === html ? null : /<body\b[^>]*>/i.exec(html);
	if (!bodyTag) return html;
	const start = bodyTag.index + bodyTag[0].length;
	const preheader = openingTextPreheader(visible.slice(start));
	if (preheader === openingTextPreheader(html.slice(start))) return html;
	return html.slice(0, start) + preheader + html.slice(start);
}
