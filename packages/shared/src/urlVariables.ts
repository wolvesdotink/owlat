import { decodeHtmlEntities } from '@owlat/mail-message/text/htmlToPlainText';

/**
 * Template variables inside URLs, for the send, the editor preview and saved
 * replies.
 *
 * A value that fills part of a URL is percent-encoded for its place, so `&`,
 * `#` or `+` in it cannot end or change it. A value that is the whole URL, or
 * its start up to the end of the host, is used as supplied: it brings its own
 * structure.
 *
 * Pure: it runs in Convex, Node and the browser.
 */

interface Span {
	start: number;
	end: number;
}

/** A start tag; an unclosed one runs to the end, so no text is scanned twice. */
const START_TAG = /<[a-z](?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^"'>])*/gi;
/** The attributes holding a URL. The other branches step over quoted values. */
const URL_ATTRIBUTE =
	/"[^"]*"?|'[^']*'?|\s(?:(?:xlink:)?href|src|background|(style))\s*=\s*("[^"]*"?|'[^']*'?|[^\s"'>]+)/gi;
const CSS_URL = /url\(\s*(?:&quot;|&#39;|["'])?([^)]*)/gi;

/**
 * The URLs in rendered HTML, in document order. Read from the source and not
 * from a parsed tree, because the Outlook markup sits in conditional comments.
 */
function urlsInHtml(html: string): Span[] {
	const spans: Span[] = [];
	for (const tag of html.matchAll(START_TAG)) {
		if (!tag[0].includes('{{')) continue;
		for (const attribute of tag[0].matchAll(URL_ATTRIBUTE)) {
			const quoted = attribute[2];
			if (quoted === undefined) continue;
			const value = quoted.replace(/^["']|["']$/g, '');
			const end = tag.index + attribute.index + attribute[0].length;
			const start = end - quoted.length + (/^["']/.test(quoted) ? 1 : 0);
			if (!attribute[1]) {
				spans.push({ start, end: start + value.length });
				continue;
			}
			for (const css of value.matchAll(CSS_URL)) {
				const cssEnd = start + css.index + css[0].length;
				spans.push({ start: cssEnd - css[1]!.length, end: cssEnd });
			}
		}
	}
	return spans;
}

/**
 * The URL a plain text ends with, or '' when its last word holds none. A label
 * such as `Hotel:` or `Tel:` is prose, so `tel:` and `mailto:` count only as a
 * lowercase word of their own.
 */
const urlAtEndOf = (text: string): string =>
	/(?:[hH][tT]{2}[pP][sS]?:\/\/|(?<![\p{L}\p{N}])(?:mailto|tel):)\S*$/u.exec(text)?.[0] ?? '';

/** Nothing yet, or no further than the host. */
const URL_START = /^\s*(?:(?:[a-z][a-z\d+.-]*:)?\/\/[^/\\]*|[^:/\\]*)$/i;

/** Already percent-encoded: it has an escape and nothing an encoder would touch. */
const ENCODED_COMPONENT = /^(?:[\w.!~*'()+-]|%[\da-f]{2})+$/i;
const ENCODED_PATH = /^(?:[\w.!~*'()+/@:;,=&$-]|%[\da-f]{2})+$/i;

const percent = (char: string): string => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;

/** `value` encoded for its place right after `url`, the URL up to it. */
function encodeForUrl(value: string, url: string): string {
	const inPath = !/[?#]/.test(url);
	if (inPath && URL_START.test(url)) return value;
	// A prepared `a=1&b=2` in the place of whole parameters.
	if (/[?&]$/.test(url) && /^[^&=]+=/.test(value)) return value;
	if (value.includes('%') && (inPath ? ENCODED_PATH : ENCODED_COMPONENT).test(value)) return value;
	// The encoders throw on half of a surrogate pair.
	const text = value.replace(/\p{Surrogate}/gu, '\ufffd');
	// A path keeps its slashes, and an address or phone number its `@` and `+`.
	// A quote would end a CSS `url()`, and in a query so would a parenthesis,
	// which also ends a link in the text part.
	return inPath
		? encodeURI(text).replace(/[?#']/g, percent)
		: encodeURIComponent(text).replace(/['()]/g, percent);
}

/** Stands for the unsubscribe page, which a later pass fills in. */
const DEFERRED_URL = 'https://deferred.invalid/?';

/**
 * Encodes the values of one template's tokens, called once per token in order
 * of appearance with the token's place in `content`. A token outside a URL
 * gets its value back. `deferred` is the one value that is itself a token for
 * a later pass; it is always kept. A token that stays in the text is left out.
 */
export function urlValueEncoder(
	content: string,
	options: { html: boolean; deferred?: string }
): (value: string, token: Span) => string {
	const spans = options.html ? urlsInHtml(content) : [{ start: 0, end: content.length }];
	let next = 0;
	let read = 0;
	// What the current URL is so far, with the values before this token filled.
	let written = '';
	return (value, token) => {
		while (next < spans.length && spans[next]!.end < token.end) next++;
		const span = spans[next];
		if (!span || span.start > token.start) return value;
		if (read <= span.start) {
			read = span.start;
			written = '';
		}
		const literal = content.slice(read, token.start);
		read = token.end;
		// In plain text only the last word can be the URL a token continues.
		written = options.html
			? written + decodeHtmlEntities(literal)
			: (written + literal).replace(/^.*[\s<>"]/s, '');
		const url = options.html ? written : urlAtEndOf(written);
		const encoded = value === options.deferred ? value : encodeForUrl(value, url);
		written += value === options.deferred ? DEFERRED_URL : encoded;
		return encoded;
	};
}
