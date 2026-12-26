/**
 * The words and links a person can see in an HTML mail body, for the check that
 * decides whether a trusted sender's message looks like phishing. It must not
 * miss a link that the reader shows, so it reads the body the reader's way
 * (`apps/web/app/utils/postboxRenderPipeline.ts`): the same sanitizer, and the
 * quoted part also on its own. Cutting a body at its quote can bring markup to
 * life that a comment or a `<textarea>` hides in the whole.
 *
 * Not a Convex function module.
 */

import sanitizeHtml from 'sanitize-html';
import { POSTBOX_SANITIZE_CONFIG } from '@owlat/shared/postboxSanitize';
import { splitQuotedHtml } from '@owlat/shared/quotedText';

export interface VisibleBody {
	/** Every word, once as a browser may join it across tags and once with tags as spaces. */
	text: string;
	links: Array<{ href: string; text: string }>;
}

/** The reader's tags, with only link targets kept, and those of any scheme. */
const LINKS_CONFIG: sanitizeHtml.IOptions = {
	...POSTBOX_SANITIZE_CONFIG,
	allowedTags: [...(POSTBOX_SANITIZE_CONFIG.allowedTags || []), 'area'],
	allowedAttributes: { a: ['href'], area: ['href', 'alt'] },
	allowedSchemesAppliedToAttributes: [],
};

/**
 * Tags that always break a line. Any other can sit inside a word without a trace,
 * a `<div>` too when it is styled inline, so only these separate words here.
 */
const BREAK_TAGS = new Set(['br', 'hr']);

/** The sanitizer writes `<` and `>` as references, so a token ends at its first `>`. */
const TAG_RE = /<(\/?)([a-z][a-z0-9]*)([^>]*)>/g;

/** Longer text names no site in the reader either (`textClaimedHost`). */
const MAX_LINK_TEXT = 2048;

/** Undo the escapes the sanitizer writes (`&amp;` last). */
function unescape(value: string): string {
	return value
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, '&');
}

function attribute(attrs: string, name: 'href' | 'alt'): string | undefined {
	const value = new RegExp(` ${name}="([^"]*)"`).exec(attrs)?.[1];
	return value === undefined ? undefined : unescape(value);
}

/** Text without invisible characters, each run of blanks as one space. */
class PlainText {
	value = '';
	add(text: string): void {
		const words = text.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ');
		this.value += this.value.endsWith(' ') ? words.replace(/^ /, '') : words;
	}
	since(start: number): string {
		return this.value.slice(start, start + MAX_LINK_TEXT).trim();
	}
}

function readPart(html: string, links: VisibleBody['links']): string {
	const flat = sanitizeHtml(html, LINKS_CONFIG);
	// A browser can run words together across a tag, the reader's marker
	// (`applyLinkTransparency`) puts a space there. A site shown either way counts.
	const joined = new PlainText();
	const spaced = new PlainText();
	// Each open link collects all text up to its own end tag. Links can nest (a
	// table cell inside a link can hold another), and then a click may open either.
	const open: Array<{ href: string | undefined; joined: number; spaced: number }> = [];
	let unmarked = 0;
	const add = ({ href }: { href: string | undefined }, text: string) => {
		if (href !== undefined) links.push({ href, text });
	};
	let at = 0;
	for (const token of flat.matchAll(TAG_RE)) {
		const [tag, slash, name = '', attrs = ''] = token;
		const text = unescape(flat.slice(at, token.index));
		at = token.index + tag.length;
		joined.add(text);
		spaced.add(text);
		if (name === 'a' && slash) {
			// The reader's marker reads a link up to the first end tag, a browser up to its own.
			for (const link of open.slice(unmarked)) add(link, spaced.since(link.spaced));
			const link = open.pop();
			if (link) add(link, joined.since(link.joined));
			unmarked = open.length;
		}
		if (name === 'area') {
			// The reader drops this tag, so it must not separate words.
			add({ href: attribute(attrs, 'href') }, attribute(attrs, 'alt') ?? '');
			continue;
		}
		spaced.add(' ');
		if (BREAK_TAGS.has(name)) joined.add(' ');
		if (name === 'a' && !slash) {
			const href = attribute(attrs, 'href');
			open.push({ href, joined: joined.value.length, spaced: spaced.value.length });
		}
	}
	const rest = unescape(flat.slice(at));
	joined.add(rest);
	spaced.add(rest);
	return `${joined.value}\n${spaced.value}`;
}

export function visibleBody(html: string): VisibleBody {
	const links: VisibleBody['links'] = [];
	const split = splitQuotedHtml(html);
	const parts = split.hasQuote ? [html, split.fresh, split.quoted] : [html];
	return { text: parts.map((part) => readPart(part, links)).join('\n'), links };
}
