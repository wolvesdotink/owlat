/**
 * Turning a composer draft's HTML into the plain text the deterministic
 * pre-send checks read.
 *
 * Both the pre-send preflight (`postboxPreflight.ts`) and the forgot-attachment
 * hint (`attachmentMention.ts`) match prose against a body that is HTML, and
 * both must NOT match the quoted reply chain: a `[TODO]` or an "attached" in
 * the mail you are replying to belongs to its author, not to this draft.
 * Getting that split wrong is what makes a warning fire on a message that is
 * fine — the fastest way to teach people to dismiss every warning — so the
 * splitting lives in one tested place.
 *
 * Pure string work (no DOM), so it runs identically in unit tests and in the
 * browser.
 */

import { splitQuotedHtml } from '@owlat/shared/quotedText';

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	apos: "'",
	gt: '>',
	lt: '<',
	nbsp: ' ',
	quot: '"',
};

/** Decode the handful of entities a composer body realistically carries. */
function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
		if (body.startsWith('#')) {
			const code =
				body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: whole;
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
	});
}

/**
 * Every script and style element replaced by a space; one that nobody closes
 * stays. A body can hold thousands of openings, in a quoted link title for
 * example, so what is missing after one of them is not looked for again.
 * `meter`, when given, counts the characters read.
 */
export function dropScriptAndStyle(html: string, meter?: { chars: number }): string {
	const read = (from: number, to: number) => {
		if (meter) meter.chars += (to === -1 ? html.length : to) - from;
	};
	const opening = /<(script|style)\b/gi;
	const closing: Record<string, RegExp | null> = { script: /<\/script>/gi, style: /<\/style>/gi };
	let out = '';
	let kept = 0;
	let scanned = 0;
	let tagEnd = -1;
	for (let open = opening.exec(html); open; open = opening.exec(html)) {
		read(scanned, open.index);
		scanned = open.index;
		if (tagEnd < open.index) {
			tagEnd = html.indexOf('>', open.index);
			read(open.index, tagEnd);
			if (tagEnd === -1) break;
		}
		const name = open[1]!.toLowerCase();
		const close = closing[name];
		if (!close) continue;
		close.lastIndex = tagEnd + 1;
		const end = close.exec(html);
		read(tagEnd, end ? end.index : -1);
		if (!end) {
			closing[name] = null;
			continue;
		}
		out += `${html.slice(kept, open.index)} `;
		kept = close.lastIndex;
		scanned = kept;
		opening.lastIndex = kept;
	}
	return out + html.slice(kept);
}

/**
 * The visible text of an HTML fragment: script/style contents dropped, tags
 * replaced by a space (so `<b>at</b>tached` never welds into a false match),
 * entities decoded, whitespace collapsed.
 */
export function draftPlainText(html: string): string {
	const markup = dropScriptAndStyle(html);
	// Up to the last `>` every `<` finds an end. After it none does, and looking
	// for one from each `<` would cost the square of their number.
	const lastTagEnd = markup.lastIndexOf('>') + 1;
	const text = markup.slice(0, lastTagEnd).replace(/<[^>]*>/g, ' ') + markup.slice(lastTagEnd);
	return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

const MAX_DISPLAY_LENGTH = 40;

/**
 * Clip a snippet of the draft down to something that fits in a one-line chip or
 * a dialog sentence. Both guards quote the evidence back at the sender, and
 * both need the same ceiling.
 */
export function clipForDisplay(value: string, max = MAX_DISPLAY_LENGTH): string {
	const trimmed = value.trim().replace(/\s+/g, ' ');
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export interface DraftTextParts {
	/** Plain text of what the sender actually wrote. */
	fresh: string;
	/** Plain text of the quoted original, empty when there is no quote. */
	quoted: string;
	/** Whether a quote boundary was detected at all. */
	hasQuote: boolean;
	/** The fresh half as HTML — link checks need the markup, not the text. */
	freshHtml: string;
}

/** Split a draft body into its fresh and quoted halves, each as plain text. */
export function draftTextParts(bodyHtml: string): DraftTextParts {
	const split = splitQuotedHtml(bodyHtml);
	let quoted: string | undefined;
	return {
		fresh: draftPlainText(split.fresh),
		// Built when a caller asks. The composer splits the draft while the person
		// types, the quoted mail can be hundreds of kilobytes, and most callers
		// read only what the sender wrote.
		get quoted() {
			quoted ??= draftPlainText(split.quoted);
			return quoted;
		},
		hasQuote: split.hasQuote,
		freshHtml: split.fresh,
	};
}
