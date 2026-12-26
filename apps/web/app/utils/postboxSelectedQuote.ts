/**
 * A passage the person selected in a message and chose to quote in their
 * reply: what the passage becomes, and where a further passage goes in a body
 * that already holds some.
 *
 * The block is a `gmail_quote`, so Answer mode's split (`splitAnswerBody`)
 * counts it as part of the seeded tail, out of reach of an AI draft that
 * replaces what was written, and every mail client folds it as quoted text.
 * Its second class (`SELECTED_QUOTE_CLASS`, kept in utils/answerMode with the
 * fold and content rules that read it) keeps Answer mode from folding it away
 * with the full quoted original: the person asked for this passage, so it
 * stays on screen.
 *
 * Pure string work (no DOM), so it runs the same in tests and in the browser.
 */
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { SELECTED_QUOTE_CLASS } from './answerMode';

/**
 * The selected text as it is quoted: line endings unified, non-breaking spaces
 * made plain, trailing spaces and runs of blank lines dropped, outer
 * whitespace trimmed. Empty when nothing but whitespace was selected.
 */
export function normalizeQuotedPassage(text: string): string {
	return text
		.replace(/\r\n?/g, '\n')
		.replace(/ /g, ' ')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/, ''))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** A selected-quote block opening at the start of the string (after spacing). */
const LEADING_SELECTED_QUOTE = new RegExp(
	`^(?:\\s|<br\\s*/?>)*<div\\b[^>]*\\bclass=["'][^"']*\\b${SELECTED_QUOTE_CLASS}\\b[^"']*["'][^>]*>`,
	'i'
);

/**
 * Offset just past the `</div>` that closes the `<div>` whose content starts at
 * `from`, or null when the markup is unbalanced.
 */
export function divBlockEnd(html: string, from: number): number | null {
	const tags = /<(\/?)div\b[^>]*>/gi;
	tags.lastIndex = from;
	let depth = 1;
	for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
		depth += tag[1] ? -1 : 1;
		if (depth === 0) return tag.index + tag[0].length;
	}
	return null;
}

/** Offset just past the selected-quote block starting at `from`, or null. */
function selectedQuoteBlockEnd(html: string, from: number): number | null {
	const open = LEADING_SELECTED_QUOTE.exec(html.slice(from));
	return open ? divBlockEnd(html, from + open[0].length) : null;
}

/**
 * `bodyHtml` with the selected-quote block `blockHtml` added after the passages
 * already quoted this way, else where the written part ends (before the
 * signature and the quoted original), so several passages read in the order
 * they were picked. What was written, the signature and the original stay as
 * they were.
 */
export function insertSelectedQuote(bodyHtml: string, blockHtml: string): string {
	const { fresh, tail } = splitAnswerBody(bodyHtml);
	let at = 0;
	for (
		let end = selectedQuoteBlockEnd(tail, at);
		end !== null;
		end = selectedQuoteBlockEnd(tail, at)
	) {
		at = end;
	}
	return `${fresh}${tail.slice(0, at)}${blockHtml}${tail.slice(at)}`;
}
