/**
 * The header block of a message, as the `header:` conditions of a filter read
 * it (`filtersEval.ts`). It is not on the message row, so whoever holds the raw
 * bytes cuts it out here: the ingest action for the delivery mutation, and the
 * action behind a run over existing mail.
 *
 * Isolate-safe; not a Convex function.
 */

import { decodeRawHeaderValue, splitHeaderLines } from '@owlat/mail-message/parse/headers';

/** How much of a message is searched for its headers, and the most that is carried. */
export const FILTER_HEADER_BYTES = 64 * 1024;

export interface HeaderBlock {
	/** The raw header fields, one char per byte. */
	text: string;
	/** The headers went on past {@link FILTER_HEADER_BYTES}: a field may be missing. */
	isCut: boolean;
}

/** The header block of a raw message, given as a binary string. */
export function headerBlockOf(rawBinary: string): HeaderBlock {
	const start = rawBinary.slice(0, FILTER_HEADER_BYTES);
	const end = /^\r?\n|\r?\n\r?\n/.exec(start);
	if (end) return { text: start.slice(0, end.index), isCut: false };
	if (rawBinary.length <= FILTER_HEADER_BYTES) return { text: start, isCut: false };
	// Only whole fields: the last one may go on past the cut.
	const lastField = [...start.matchAll(/\n(?=[^ \t])/g)].pop();
	return { text: start.slice(0, lastField?.index ?? 0), isCut: true };
}

/** The decoded values of one block's fields by name, split once however many rules ask. */
export class HeaderFields {
	private readonly fields: Map<string, string[]>;
	readonly isCut: boolean;

	constructor(block: HeaderBlock) {
		this.fields = splitHeaderLines(block.text);
		this.isCut = block.isCut;
	}

	/** One value per occurrence; none when no field has the name. */
	values(name: string): string[] {
		return (this.fields.get(name) ?? []).map(decodeRawHeaderValue);
	}
}

/** A header name as a person types it: `X-List`, `x-list` and `X-List:` are one name. */
export function headerNameOf(typed: string | undefined): string {
	return (typed ?? '').trim().replace(/:$/, '').trim().toLowerCase();
}
