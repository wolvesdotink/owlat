/**
 * The links of an HTML body as a browser sees them, for a reader that must not
 * miss one: the approval card of an outgoing send and the phishing check behind
 * "never goes to Spam".
 *
 * Not a Convex function module.
 */

import sanitizeHtml from 'sanitize-html';
import { htmlToPlainText } from '@owlat/shared/html';

export interface HtmlLink {
	/** The target as written, with its character references decoded. */
	href: string;
	/** What the reader sees as the link. */
	text: string;
}

/**
 * A parse that keeps only links and text. The sanitizer's parser reads the
 * markup the way a browser tokenizes it, so a `>` inside a quoted attribute or
 * an unquoted `href` cannot hide a link from the list the way a regex over the
 * raw markup would let it. Its output carries no tag but `a` and `area`, with
 * attribute values escaped, which the token walk below can read safely. No
 * scheme filter: a `javascript:` or `data:` target is listed as what it is.
 * Script and style text never renders, so it is not part of a link's text.
 */
const LINKS_ONLY: sanitizeHtml.IOptions = {
	allowedTags: ['a', 'area'],
	allowedAttributes: { a: ['href'], area: ['href', 'alt'] },
	allowedSchemesAppliedToAttributes: [],
	disallowedTagsMode: 'discard',
	nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'title'],
};

const TOKEN_RE = /<a(?: href="([^"]*)")?>|<\/a>|<area\b([^>]*)>/g;
const ATTR_RE = (name: string) => new RegExp(`\\b${name}="([^"]*)"`);

/** Undo the four escapes the sanitizer writes into attribute values (`&amp;` last). */
function unescapeAttr(value: string): string {
	return value
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, '&');
}

/** The links of an HTML body, in document order. */
export function htmlLinks(html: string): HtmlLink[] {
	const flat = sanitizeHtml(html, LINKS_ONLY);
	const links: HtmlLink[] = [];
	let open: { href: string; text: string } | null = null;
	let at = 0;
	const close = () => {
		if (open) links.push({ href: open.href, text: htmlToPlainText(open.text) });
		open = null;
	};
	for (const token of flat.matchAll(TOKEN_RE)) {
		if (open) open.text += flat.slice(at, token.index);
		at = token.index + token[0].length;
		if (token[0] === '</a>') {
			close();
		} else if (token[0].startsWith('<area')) {
			const href = ATTR_RE('href').exec(token[2] ?? '')?.[1];
			const alt = ATTR_RE('alt').exec(token[2] ?? '')?.[1];
			if (href !== undefined) {
				links.push({ href: unescapeAttr(href), text: alt ? unescapeAttr(alt) : '' });
			}
		} else {
			// A browser closes an open link when the next one starts.
			close();
			if (token[1] !== undefined) open = { href: unescapeAttr(token[1]), text: '' };
		}
	}
	if (open) {
		open.text += flat.slice(at);
		close();
	}
	return links;
}
