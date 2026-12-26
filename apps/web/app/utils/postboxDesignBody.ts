/**
 * The marker around a design's words in the message body.
 *
 * While the composer's design is open, the blocks are what is sent, and the
 * written part of `bodyHtml` holds the same words inside one marked `<div>`
 * (`postboxDesignSync` writes it). Everything that reads the body keeps working
 * on what the message says: the checks before sending, the gap guard here and
 * on the server, the Coach, the draft list. The marker is how opening the
 * design again tells its own words from text written outside of it.
 *
 * A leaf without the email builder, because the composer reads it with no
 * design open.
 */

const OPEN = '<div data-postbox-design="true">';
const CLOSE = '</div>';

/** A design's words as the written part of the body. */
export function markDesignText(html: string): string {
	return html ? `${OPEN}${html}${CLOSE}` : '';
}

/** Whether the written part `fresh` came from a design. */
export function isDesignText(fresh: string): boolean {
	return fresh.startsWith(OPEN);
}

/** The words of a marked written part, as plain writing holds them. */
export function unmarkDesignText(fresh: string): string {
	if (!isDesignText(fresh)) return fresh;
	const inner = fresh.slice(OPEN.length);
	return inner.endsWith(CLOSE) ? inner.slice(0, -CLOSE.length) : inner;
}
