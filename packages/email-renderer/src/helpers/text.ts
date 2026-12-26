/**
 * Plaintext extraction helpers. Used by text/rawHtml/table block modules to
 * convert HTML fragments into the multipart text/plain body.
 */

import { dropHiddenContent, escapeHtml, htmlToPlainText } from '@owlat/shared/html';

const LIST_TAG = /<(\/?)(ol|ul|li)(?=[\s/>])([^<>]*)>/gi;

/** Each list item with its marker in place of its tag: a dash, or its number in an `<ol>`. */
const withListMarkers = (html: string): string => {
	/** The open lists: the number of the next item, or `null` in a bullet list. */
	const lists: (number | null)[] = [];
	return html.replace(LIST_TAG, (tag, slash: string, name: string, attributes: string) => {
		if (name.toLowerCase() !== 'li') {
			if (slash) lists.pop();
			else if (name.toLowerCase() === 'ul') lists.push(null);
			else lists.push(Number(/\sstart\s*=\s*["']?(\d+)/i.exec(attributes)?.[1] ?? 1));
			return tag;
		}
		if (slash) return tag;
		const number = lists[lists.length - 1] ?? null;
		if (number === null) return '  - ';
		lists[lists.length - 1] = number + 1;
		return `  ${number}. `;
	});
};

/**
 * Text of an HTML fragment for the multipart text/plain body: the shared
 * {@link htmlToPlainText} pass with block breaks kept (it drops script and style,
 * decodes every entity once and stays linear on hostile input). Two plain-text
 * mail conventions sit on top of it: a list item reads as `  - item`, or
 * `  1. item` in a numbered list, and a line carries no trailing blanks.
 */
export const stripHtml = (html: string): string =>
	htmlToPlainText(withListMarkers(dropHiddenContent(html, '')), { preserveBreaks: true })
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n');

/**
 * Anchor with a double-quoted, single-quoted, or unquoted href. The label is
 * matched lazily across markup so `<a href="x"><strong>Buy</strong></a>` keeps
 * its visible text.
 */
const ANCHOR_RE = /<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>([\s\S]*?)<\/a>/gi;

/**
 * Expand `<a href="X">Y</a>` to `Y (X)` so links survive plaintext output.
 * Bare anchors (no visible text or text equal to href) collapse to just the URL,
 * as do `mailto:`/`tel:` links whose label already IS the address.
 *
 * The result is HTML for {@link stripHtml} to decode, so the label goes back
 * escaped. A `<b>` its text spells out would be dropped as a tag otherwise.
 */
export const extractLinks = (html: string): string =>
	html.replace(ANCHOR_RE, (_full, dq?: string, sq?: string, bare?: string, label?: string) => {
		const url = (dq ?? sq ?? bare ?? '').trim();
		const cleanLabel = stripHtml(label ?? '');
		if (!url) return escapeHtml(cleanLabel);
		// The label is decoded, so the address it is compared with has to be too.
		const address = stripHtml(url);
		if (!cleanLabel || cleanLabel === address) return url;
		// `mailto:hi@example.com` labelled "hi@example.com" reads as a duplicate.
		if (address === `mailto:${cleanLabel}` || address === `tel:${cleanLabel}`) {
			return escapeHtml(cleanLabel);
		}
		return `${escapeHtml(cleanLabel)} (${url})`;
	});

/** Underline characters per heading level; `h3` and paragraphs get none. */
const HEADING_RULES: Record<string, string> = { h1: '=', h2: '-' };

/** Longest line in a multi-line heading, capped so the rule stays readable. */
const MAX_RULE_WIDTH = 72;

/**
 * Render a heading as setext-style underlined text (`Title` + `=====`), the
 * convention plain-text mail readers recognise as a section break. Levels
 * without a rule character are returned unchanged.
 */
export const underlineHeading = (text: string, level: string): string => {
	const rule = HEADING_RULES[level];
	if (!rule || !text) return text;
	const width = Math.min(MAX_RULE_WIDTH, Math.max(...text.split('\n').map((line) => line.length)));
	return `${text}\n${rule.repeat(width)}`;
};

/**
 * Text no client breaks by itself. They all do after a hyphen, unless a digit
 * follows, at a soft hyphen, a dash or an ellipsis, and anywhere in Thai, Khmer
 * or East Asian text.
 */
const UNBROKEN =
	/(?:[^\s\-\u00ad\u0e00-\u109f\u1780-\u17ff\u200b\u2010\u2012-\u2014\u2026\u2e80-\uffff]|-(?=\d))+/g;

/** The length of the longest run in `text` that no client breaks by itself. */
export const longestRun = (text: string): number =>
	Math.max(0, ...(text.match(UNBROKEN) ?? []).map((run) => run.length));

/** Tells an address, a file name or a token from a word. */
const HAS_SIGN_OR_DIGIT = /\w\P{L}+\w/u;

/** A narrower word fits on a phone, also in a column of two that takes room from the other. */
const PHONE_WORD_WIDTH = 240;

/** Shorter words are ordinary ones, even where they do not fit in a narrow column. */
const LONG_WORD_LENGTH = 20;

/**
 * The styles that let a long address or word in `text` break where it does not
 * fit in `width` pixels or on a phone, or none when `text` holds neither. A
 * character counts as half the font size wide.
 *
 * Only for such text, because a table may then make a column narrower than the
 * longest word in it. A column that does not stack grows to hold its words on a
 * phone, and would break ordinary ones instead. A placeholder does not count,
 * as its value may be short.
 *
 * Yahoo follows `word-wrap` alone, and Safari before 15.4 does not know its
 * `anywhere`. Gmail and Yahoo do not know the newer name `overflow-wrap`.
 * Outlook on Windows breaks no word for any of them, so the column grows there.
 */
export const longWordStyles = (text: string, fontSize: number, width: number): string[] =>
	(text.replace(/\{\{[^{}]*\}\}/g, '').match(UNBROKEN) ?? []).some((run) => {
		const runWidth = (run.length * fontSize) / 2;
		return (
			runWidth > PHONE_WORD_WIDTH ||
			(run.length >= LONG_WORD_LENGTH && (runWidth > width || HAS_SIGN_OR_DIGIT.test(run)))
		);
	})
		? ['word-break:break-word', 'word-wrap:anywhere']
		: [];
