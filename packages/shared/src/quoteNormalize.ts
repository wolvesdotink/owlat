/**
 * Quote normalization shared by interpretation grounding
 * (`apps/api/convex/mail/interpret/quoteMatch.ts`) and the reader that marks a
 * cited quote in a rendered body (`apps/web/app/utils/postboxQuoteHighlight.ts`),
 * so both count the same matches of the same words.
 *
 * A quote counts as verbatim when it appears after both sides go through
 * {@link normalizeForQuote}: Unicode NFKC over complete combining sequences,
 * curly quotes and dashes folded to ASCII, invisible format characters
 * (zero-width spaces and joiners, soft hyphens, BOM) dropped, and every
 * whitespace run collapsed to one space. Case and everything else must match.
 *
 * Pure.
 */

const SINGLE_QUOTES = /[‘’‚‛′´`]/g;
const DOUBLE_QUOTES = /[“”„‟″«»]/g;
const DASHES = /[‐-―−﹘﹣－]/g;
const INVISIBLE = /^[­​-‍⁠﻿]$/;
/** Sequences joined into one run beyond this many: hostile input only. */
const MAX_RUN = 32;

function fold(normalized: string): string {
	return normalized.replace(SINGLE_QUOTES, "'").replace(DOUBLE_QUOTES, '"').replace(DASHES, '-');
}

/** The normalized form of `text` (see the module header). */
export function normalizeForQuote(text: string): string {
	return normalizeWithMap(text).normalized;
}

export interface NormalizedText {
	normalized: string;
	/** Per normalized UTF-16 unit: the original range it came from. */
	from: number[];
	to: number[];
}

/** A combining mark: it joins the combining sequence before it. */
const MARK = /^\p{M}$/u;

/**
 * {@link normalizeForQuote}, plus a map from each normalized UTF-16 unit back
 * to `text`. Invisible characters go first. NFKC then runs per complete
 * combining sequence: a starter with ALL the marks after it, composing or not,
 * so canonical reordering inside the sequence is the one whole-string NFKC
 * does. Neighbouring sequences that still interact (halfwidth `ｶ` + `ﾞ` into
 * `ガ`, conjoining Hangul jamo into a syllable) are joined into one run: a
 * sequence joins the run before it when normalizing them together differs
 * from normalizing them apart. A sequence starting with ASCII never joins.
 * Every output unit maps to its run's source range.
 */
export function normalizeWithMap(text: string): NormalizedText {
	const map: MapBuilder = { out: [], from: [], to: [] };
	// ASCII is its own NFKC form and never joins the text before it, so a unit
	// whose successor is ASCII too (no combining or invisible character attaches
	// to it) needs none of the Unicode work. Most mail is almost only that.
	let i = 0;
	while (i < text.length) {
		const start = i;
		while (i < text.length && !isPlainAscii(text, i)) i++;
		if (i > start) appendNormalized(map, text.slice(start, i), start);
		for (; i < text.length && isPlainAscii(text, i); i++) appendAscii(map, text, i);
	}
	const { out, from, to } = map;
	if (out[out.length - 1] === ' ') {
		out.pop();
		from.pop();
		to.pop();
	}
	return { normalized: out.join(''), from, to };
}

/** {@link NormalizedText} while it is being built, one entry per unit. */
interface MapBuilder {
	out: string[];
	from: number[];
	to: number[];
}

/** Whether the unit at `i` is ASCII with nothing but ASCII (or the end) after it. */
function isPlainAscii(text: string, i: number): boolean {
	return text.charCodeAt(i) < 0x80 && !(text.charCodeAt(i + 1) >= 0x80);
}

/** Append one plain ASCII unit: a blank joins the run before it, the rest is kept. */
function appendAscii({ out, from, to }: MapBuilder, text: string, at: number): void {
	const code = text.charCodeAt(at);
	if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) {
		if (out.length === 0) return;
		if (out[out.length - 1] === ' ') {
			to[to.length - 1] = at + 1;
			return;
		}
		out.push(' ');
	} else {
		// The backtick is the one ASCII character `fold` changes.
		out.push(code === 0x60 ? "'" : (text[at] as string));
	}
	from.push(at);
	to.push(at + 1);
}

/** Append `text`, which starts at `offset` in the original, by the full rules. */
function appendNormalized({ out, from, to }: MapBuilder, text: string, offset: number): void {
	const emit = (run: string, start: number, end: number) => {
		for (const char of fold(run)) {
			if (/\s/.test(char)) {
				if (out.length === 0) continue;
				if (out[out.length - 1] === ' ') {
					to[to.length - 1] = end;
					continue;
				}
				out.push(' ');
				from.push(start);
				to.push(end);
				continue;
			}
			// One entry per UTF-16 unit: matching indexes the joined string by unit,
			// and an astral character is two of them.
			for (let k = 0; k < char.length; k++) {
				out.push(char[k] as string);
				from.push(start);
				to.push(end);
			}
		}
	};

	// 1. Combining sequences over the visible code points.
	const sequences: { text: string; start: number; end: number }[] = [];
	let i = offset;
	for (const cp of text) {
		const start = i;
		i += cp.length;
		const open = sequences[sequences.length - 1];
		if (INVISIBLE.test(cp)) {
			// Never visible: dropped before normalization, its range joins the sequence.
			if (open) open.end = i;
			continue;
		}
		if (open && MARK.test(cp)) {
			open.text += cp;
			open.end = i;
		} else {
			sequences.push({ text: cp, start, end: i });
		}
	}

	// 2. Runs of sequences that interact, each normalized as a whole.
	let run = '';
	let runNormalized = '';
	let runLength = 0;
	let runStart = 0;
	let runEnd = 0;
	for (const sequence of sequences) {
		const single = sequence.text.normalize('NFKC');
		if (run && sequence.text.charCodeAt(0) >= 0x80 && runLength < MAX_RUN) {
			const joined = (run + sequence.text).normalize('NFKC');
			if (joined !== runNormalized + single) {
				run += sequence.text;
				runNormalized = joined;
				runLength++;
				runEnd = sequence.end;
				continue;
			}
		}
		if (run) emit(runNormalized, runStart, runEnd);
		run = sequence.text;
		runNormalized = single;
		runLength = 1;
		runStart = sequence.start;
		runEnd = sequence.end;
	}
	if (run) emit(runNormalized, runStart, runEnd);
}
