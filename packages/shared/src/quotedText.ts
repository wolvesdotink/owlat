/**
 * Heuristic split of an email body into "fresh" content vs. the quoted reply
 * chain. Pure string logic (no DOM) so it runs unchanged in
 * the browser (Postbox composer) AND on the Convex server (voice-profile
 * sampling, which must strip quoted originals out of the user's SENT bodies
 * before learning their writing voice).
 *
 * Returns { fresh, quoted } slices of the input HTML / text. If no quote
 * boundary is detected, `quoted` is empty and `hasQuote` is false.
 *
 * Heuristics (in order):
 *   1. Gmail's `<div class="gmail_quote">` wrapper
 *   2. Outlook's reply header block (desktop's top-bordered "From:" div,
 *      Outlook on the web's `divRplyFwdMsg`) and its older `_____` separator
 *   3. Generic `<blockquote>` blocks (Apple Mail, Outlook web)
 *   4. "On <date>, <name> wrote:" attribution lines (EN / DE / FR)
 *   5. Plain-text `> ` quote lines (text mode only)
 */

import { htmlToPlainText } from './html';

export interface QuotedSplitResult {
	fresh: string;
	quoted: string;
	hasQuote: boolean;
}

/** "On … wrote:" attribution lines (EN / DE / FR), shared with `./mailSegments`. */
export const QUOTE_ATTRIBUTION_PATTERNS = [
	/On\s+\w+,?\s+(?:[A-Z][a-z]+\s+\d{1,2}|\d{1,2}\s+[A-Z][a-z]+).*?wrote:/,
	/^Am\s+\d{1,2}\.\d{1,2}\.\d{2,4}.*?schrieb\s/,
	/^Le\s+\d{1,2}.*?écrit\s*:/,
	/^On\s+\d{1,2}\/\d{1,2}\/\d{2,4}.*?wrote:/,
];

/**
 * The shortest start of an English attribution: the first of
 * {@link QUOTE_ATTRIBUTION_PATTERNS} up to its `.*?`, with the day or month name
 * cut to one character. What is cut holds no line break, so "wrote:" follows
 * the full start on its line exactly when it follows this one.
 */
const ENGLISH_ATTRIBUTION_START = /On\s+\w+,?\s+(?:[A-Z][a-z]+\s+\d|\d{1,2}\s+[A-Z][a-z])/g;
const LINE_BREAK = /[\n\r\u2028\u2029]/g;

/**
 * Where the first English attribution starts, or -1: `search` with the first of
 * {@link QUOTE_ATTRIBUTION_PATTERNS}. That pattern looks for "wrote:" again
 * from every "On Mon, Jan 1", so a line that repeats one costs its length
 * squared. Here the next "wrote:" and the next line break are remembered.
 */
function searchEnglishAttribution(text: string): number {
	let wrote = text.indexOf('wrote:');
	let lineEnd = -1;
	const start = new RegExp(ENGLISH_ATTRIBUTION_START);
	const lineBreak = new RegExp(LINE_BREAK);
	while (wrote !== -1) {
		const match = start.exec(text);
		if (!match) return -1;
		const from = start.lastIndex;
		if (wrote < from) wrote = text.indexOf('wrote:', from);
		if (lineEnd < from) {
			lineBreak.lastIndex = from;
			lineEnd = lineBreak.exec(text)?.index ?? text.length;
		}
		if (wrote !== -1 && wrote < lineEnd) return match.index;
		start.lastIndex = match.index + 1;
	}
	return -1;
}

/** Where a quote attribution starts in `text`, or -1; the earlier pattern wins. */
function searchAttribution(text: string): number {
	const [, ...anchored] = QUOTE_ATTRIBUTION_PATTERNS;
	const english = searchEnglishAttribution(text);
	if (english >= 0) return english;
	return anchored.some((pattern) => pattern.test(text)) ? 0 : -1;
}

/**
 * `html.search(pattern)` for a pattern that opens with `<tag[^>]*`. `opening`
 * finds that `<tag`, `pattern` is sticky. Up to the next `>` a later `<tag` can
 * only match where the first one does, so only the first is tried: a run of
 * tags nobody closes is read once instead of once per tag.
 */
function searchTag(html: string, opening: RegExp, pattern: RegExp): number {
	opening.lastIndex = 0;
	for (let tag = opening.exec(html); tag; tag = opening.exec(html)) {
		pattern.lastIndex = tag.index;
		if (pattern.test(html)) return tag.index;
		const close = html.indexOf('>', opening.lastIndex);
		if (close === -1) return -1;
		opening.lastIndex = close + 1;
	}
	return -1;
}

/** The earlier of two `search` results, where -1 is "not found". */
function earlier(a: number, b: number): number {
	if (a === -1 || b === -1) return Math.max(a, b);
	return Math.min(a, b);
}

const DIV_OPENING = /<div/gi;
const HR_OPENING = /<hr/gi;
const DIV_OR_HR_OPENING = /<(?:hr|div)/gi;
// The lookahead fails a value nobody closes before the name is looked for in it.
const GMAIL_QUOTE = /<div[^>]*class=["'](?=[^"']*["'])[^"']*gmail_quote/iy;
const OUTLOOK_REPLY_DIV =
	/<div[^>]*(?:id=["']?divRplyFwdMsg\b|style=["'][^"']*border-top:\s*solid\s+#(?:e1e1e1|b5c4df)\b)/iy;
const OUTLOOK_REPLY_RULE = /<hr[^>]*>\s*<div[^>]*id=["']?divRplyFwdMsg\b/iy;
const OUTLOOK_TAG_BEFORE_SEPARATOR = /<(?:hr|div)[^>]*>(?:\s|&nbsp;)*_{4,}/iy;

/**
 * True when an HTML fragment holds any visible text (not just tags / nbsp).
 * Head content (Outlook's <style> block) is not visible text; the collapsed
 * layout already trims whitespace, a decoded `&nbsp;` and a raw U+00A0.
 */
function hasReadableText(html: string): boolean {
	return htmlToPlainText(html).length > 0;
}

export function splitQuotedHtml(html: string): QuotedSplitResult {
	if (!html) return { fresh: '', quoted: '', hasQuote: false };

	// 1. Gmail wrapper
	const gmailIdx = searchTag(html, DIV_OPENING, GMAIL_QUOTE);
	if (gmailIdx > 0) {
		return {
			fresh: html.slice(0, gmailIdx),
			quoted: html.slice(gmailIdx),
			hasQuote: true,
		};
	}

	// 2a. Outlook's reply header. Desktop Outlook opens the quoted original with
	//     a div bordered on top (`border-top:solid #E1E1E1 1.0pt`, `#B5C4DF` in
	//     older builds) holding the From / Sent / To lines; Outlook on the web
	//     writes an <hr> and then `<div id="divRplyFwdMsg">`. Only a boundary
	//     when something readable comes before it, so a bare forward still shows.
	const outlookHeader = earlier(
		searchTag(html, DIV_OPENING, OUTLOOK_REPLY_DIV),
		searchTag(html, HR_OPENING, OUTLOOK_REPLY_RULE)
	);
	if (outlookHeader > 0 && hasReadableText(html.slice(0, outlookHeader))) {
		return {
			fresh: html.slice(0, outlookHeader),
			quoted: html.slice(outlookHeader),
			hasQuote: true,
		};
	}

	// 2b. Outlook _____ separator (often inside <hr> or as text)
	const outlookSep = earlier(
		searchTag(html, DIV_OR_HR_OPENING, OUTLOOK_TAG_BEFORE_SEPARATOR),
		html.search(/_{5,}/)
	);
	if (outlookSep > 0) {
		return {
			fresh: html.slice(0, outlookSep),
			quoted: html.slice(outlookSep),
			hasQuote: true,
		};
	}

	// 3. First top-level <blockquote>. Only treat as quote boundary if
	//    there's content BEFORE it — replying to a thread leaves at least
	//    one paragraph at the top.
	const blockquoteIdx = html.search(/<blockquote/i);
	if (blockquoteIdx > 0) {
		const before = html.slice(0, blockquoteIdx);
		if (hasReadableText(before)) {
			return {
				fresh: before,
				quoted: html.slice(blockquoteIdx),
				hasQuote: true,
			};
		}
	}

	// 4. Attribution line in plain-ish HTML
	const attribution = searchAttribution(html);
	if (attribution > 0) {
		return {
			fresh: html.slice(0, attribution),
			quoted: html.slice(attribution),
			hasQuote: true,
		};
	}

	return { fresh: html, quoted: '', hasQuote: false };
}

export function splitQuotedText(text: string): QuotedSplitResult {
	if (!text) return { fresh: '', quoted: '', hasQuote: false };

	const lines = text.split('\n');
	let firstQuoteIdx = -1;

	// Attribution line or Outlook _____ separator
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? '';
		if (searchAttribution(line) >= 0 || /^_{4,}$/.test(line.trim())) {
			firstQuoteIdx = i;
			break;
		}
	}

	// Or a run of `> ` quote lines
	if (firstQuoteIdx < 0) {
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] ?? '';
			if (line.trim().startsWith('>') && i > 0) {
				firstQuoteIdx = i;
				break;
			}
		}
	}

	if (firstQuoteIdx < 0) {
		return { fresh: text, quoted: '', hasQuote: false };
	}

	return {
		fresh: lines.slice(0, firstQuoteIdx).join('\n'),
		quoted: lines.slice(firstQuoteIdx).join('\n'),
		hasQuote: true,
	};
}
