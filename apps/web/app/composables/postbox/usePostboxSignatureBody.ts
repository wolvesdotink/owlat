/**
 * Pure helpers for placing a chosen signature inside the composer body.
 *
 * The signature is a marked block, so the per-message picker can swap it for a
 * different one without touching what was typed around it. The marker is an
 * inert `data-` attribute: it survives the sanitize-html allowlist and the email
 * renderer, and is invisible to recipients.
 *
 * The block looks like:
 *   <br><br><div data-postbox-signature>…signature html…</div>
 *
 * In a reply or a forward it stands under what was written and any passage the
 * person chose to quote, and above the original mail.
 */
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { SELECTED_QUOTE_CLASS } from '~/utils/answerMode';
import { divBlockEnd } from '~/utils/postboxSelectedQuote';

/** Attribute marking the signature block so we can find/replace it later. */
const SIGNATURE_MARKER = 'data-postbox-signature';

/** A block of the body's tail with the line breaks before it: offsets into the tail. */
interface TailBlock {
	start: number;
	end: number;
	kind: 'signature' | 'original' | 'other';
}

function blockKind(openTag: string): TailBlock['kind'] {
	if (openTag.includes(SIGNATURE_MARKER)) return 'signature';
	if (openTag.includes('gmail_quote') && !openTag.includes(SELECTED_QUOTE_CLASS)) return 'original';
	return 'other';
}

/**
 * The top-level `<div>` blocks of the tail. What is nested in one is part of it:
 * a signature inside the quoted mail is its sender's.
 */
function tailBlocks(tail: string): TailBlock[] {
	const blocks: TailBlock[] = [];
	const open = /(?:<br\s*\/?>\s*){0,2}(<div\b[^>]*>)/gi;
	for (let match = open.exec(tail); match; match = open.exec(tail)) {
		// Unbalanced markup runs to the end.
		const end = divBlockEnd(tail, match.index + match[0].length) ?? tail.length;
		blocks.push({ start: match.index, end, kind: blockKind(match[1]!) });
		open.lastIndex = end;
	}
	return blocks;
}

/** Wrap signature HTML in the marked block, with the usual leading spacing. */
export function wrapSignatureBlock(html: string): string {
	return `<br><br><div ${SIGNATURE_MARKER}="true">${html}</div>`;
}

/** True when the body already carries a signature block we can swap. */
export function bodyHasSignatureBlock(body: string): boolean {
	return tailBlocks(splitAnswerBody(body).tail).some((block) => block.kind === 'signature');
}

/** The body without its signature block (if any); everything else stays as it is. */
export function stripSignatureBlock(body: string): string {
	return applySignatureToBody(body, '');
}

/**
 * Apply a chosen signature to the body: swap the one that is there, else add it
 * above the original mail, or at the end where there is none. `html` empty means
 * "no signature": an existing block is removed.
 */
export function applySignatureToBody(body: string, html: string): string {
	const { fresh, tail } = splitAnswerBody(body);
	const blocks = tailBlocks(tail);
	const current = blocks.find((block) => block.kind === 'signature');
	const original = blocks.find((block) => block.kind === 'original');
	const signature = html ? wrapSignatureBlock(html) : '';
	const without = current ? tail.slice(0, current.start) + tail.slice(current.end) : tail;
	// One below the original mail moves above it, where a reader still sees it.
	const at =
		current && !(original && original.start < current.start)
			? current.start
			: (original?.start ?? tail.length);
	return `${fresh}${without.slice(0, at)}${signature}${without.slice(at)}`;
}
