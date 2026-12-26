/**
 * Escape the HTML metacharacters &, <, >, ", '.
 *
 * Quote escaping makes the output safe in attribute values as well as text
 * nodes — the codebase once had five local escapeHtml copies with divergent
 * guarantees under the same name; this is the single canonical one.
 */
export function escapeHtml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** Escape HTML and convert newlines to <br> (for embedding plain text as HTML). */
export function escapeHtmlWithBreaks(s: string): string {
	return escapeHtml(s).replace(/\n/g, '<br>');
}

/**
 * Escape a plain-text reply body into the minimal HTML fragment it is sent as.
 * The body is final, non-templated text, so it is escaped and its newlines
 * become `<br>` rather than going through the block renderer.
 *
 * The one definition: the server sends a Team inbox reply with it
 * (`agent/agentPipeline`, `inbox/followUps`), and the web composer runs its
 * pre-send checks on its output, so the checks see what the recipient gets.
 */
export function replyBodyToHtml(text: string): string {
	return `<div>${escapeHtmlWithBreaks(text.replace(/\r\n/g, '\n'))}</div>`;
}

/**
 * HTML → plain text: drops script, style, head and comments, decodes named and
 * numeric entities, and either collapses whitespace (default) or keeps block
 * breaks (`preserveBreaks`). Implemented in `@owlat/mail-message`, the leaf both
 * this package and the MTA already depend on (it cannot import shared back), and
 * re-exported here so API and web code have one import path for HTML helpers.
 */
export {
	decodeHtmlEntities,
	dropHiddenContent,
	htmlToPlainText,
	type HtmlToPlainTextOptions,
} from '@owlat/mail-message/text/htmlToPlainText';

/** One `<a href>` element: its place in the markup, its address and its content. */
export interface AnchorSpan {
	start: number;
	end: number;
	href: string;
	/** The markup between the tags. */
	label: string;
}

/**
 * Every link of an HTML fragment, in order: an `<a` tag, the first `href` in it
 * (double-quoted, single-quoted or bare) and everything up to the next `</a>`.
 * The same links as
 * `/<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>([\s\S]*?)<\/a>/gi`,
 * which rereads the rest of the text from every `<a` and every `href` it cannot
 * finish. Each search here starts where the last one ended, so the cost follows
 * the length whatever the markup looks like.
 */
export function findAnchors(html: string): AnchorSpan[] {
	const anchors: AnchorSpan[] = [];
	const open = /<a\b/gi;
	const attribute = /href\s*=\s*(["']|(?=[^\s"'>]))/gi;
	const bareEnd = /[\s"'>]/g;
	const close = /<\/a>/gi;
	// A tag that ends after this has no `</a>` behind it.
	const lastTagEnd = html.lastIndexOf(
		'>',
		Math.max(html.lastIndexOf('</a>'), html.lastIndexOf('</A>'))
	);
	let href = attribute.exec(html);

	for (let tag = open.exec(html); tag; tag = open.exec(html)) {
		const tagEnd = html.indexOf('>', tag.index);
		if (tagEnd < 0 || tagEnd > lastTagEnd) break;
		// No `<a` inside this tag can match where this one does not.
		open.lastIndex = tagEnd + 1;
		if (href && href.index < tag.index) {
			attribute.lastIndex = tag.index;
			href = attribute.exec(html);
		}
		for (; href && href.index < tagEnd; href = attribute.exec(html)) {
			const from = attribute.lastIndex;
			const quote = href[1];
			// At the latest the next value's opening quote ends this search, so no
			// two searches for the same quote read the same text.
			bareEnd.lastIndex = from;
			const valueEnd = quote ? html.indexOf(quote, from) : bareEnd.exec(html)!.index;
			if (valueEnd < 0 || valueEnd > lastTagEnd) continue;
			const labelStart = html.indexOf('>', valueEnd) + 1;
			close.lastIndex = labelStart;
			const labelEnd = close.exec(html)!.index;
			const end = (open.lastIndex = close.lastIndex);
			anchors.push({
				start: tag.index,
				end,
				href: html.slice(from, valueEnd),
				label: html.slice(labelStart, labelEnd),
			});
			break;
		}
	}
	return anchors;
}

/**
 * The `transformTags` rule for `<ol>` that every HTML allowlist shares: an
 * interrupted list may count on from a plain positive number. sanitize-html
 * itself can only compare an attribute with a fixed list of values.
 */
export function keepListStart(tagName: string, attribs: Record<string, string>) {
	const { start, ...rest } = attribs;
	return { tagName, attribs: start && /^[1-9]\d{0,8}$/.test(start) ? attribs : rest };
}
