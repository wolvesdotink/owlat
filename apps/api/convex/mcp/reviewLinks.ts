/**
 * Every link of an outgoing send, with where it really goes, for the approval
 * card (`review` in `mcp/actionReview.ts`). The card's preview shows a link's
 * text as the recipient sees it; this list shows its target, and flags a link
 * whose text names one domain while it goes to another.
 *
 * Not a Convex function module.
 */

import { linkDestination } from '@owlat/shared/postboxLinkTransparency';
import { htmlLinks } from '../lib/htmlLinks';

/** Which part of the message a link is in. */
export type ReviewLinkPart = 'html' | 'text';

export type ReviewLink = {
	part: ReviewLinkPart;
	/** The target exactly as it goes out. */
	href: string;
	/** The target's host, or null when it is not an http(s) URL. */
	host: string | null;
	/** What the recipient reads as the link (HTML parts only). */
	text?: string;
	/** The host the text shows, present only when it is not where the link goes. */
	shownHost?: string;
};

function linkOf(part: ReviewLinkPart, href: string, text: string | undefined): ReviewLink {
	const { host, shownHost } = linkDestination(href, text ?? '');
	return {
		part,
		href,
		host,
		...(text !== undefined ? { text } : {}),
		...(shownHost ? { shownHost } : {}),
	};
}

/** A URL in plain text ends before whitespace and before punctuation that closes a sentence. */
const TEXT_URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION_RE = /[.,;:!?)\]}]+$/;

/** The URLs of the plain-text part, which mail clients make clickable. */
function textLinks(text: string): ReviewLink[] {
	return Array.from(text.matchAll(TEXT_URL_RE), (match) =>
		linkOf('text', match[0].replace(TRAILING_PUNCTUATION_RE, ''), undefined)
	);
}

/**
 * Every link in the rendered parts of a send, each listed once per part with
 * the same text. Read from the bodies the review digest covers, so the list
 * cannot disagree with what goes out.
 */
export function reviewLinks(rendered: { html: string; text: string }): ReviewLink[] {
	const all = [
		...htmlLinks(rendered.html).map(({ href, text }) => linkOf('html', href, text)),
		...textLinks(rendered.text),
	];
	const seen = new Set<string>();
	return all.filter((link) => {
		const key = JSON.stringify([link.part, link.href, link.text]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
