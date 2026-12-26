/**
 * Display names of an address. No Node globals, because Convex modules of the V8
 * runtime import this one directly.
 */

/** RFC 5322 `specials` that force a display-name `phrase` into a quoted-string. */
const PHRASE_SPECIALS = /[()<>[\]:;@\\,."]/;

/**
 * Emit a display-name phrase as it is written: ASCII, or native UTF-8 in an EAI
 * message (RFC 6532). If it already carries surrounding DQUOTEs it is returned as
 * the composer wrote it; if it contains RFC 5322 `specials` it is wrapped in a
 * quoted-string with `"`/`\` backslash-escaped, because an unquoted `Acme, Inc.`
 * reads as two mailboxes; otherwise the bare atom-run is returned verbatim.
 */
export function quotedPhrase(phrase: string): string {
	if (/^"(?:[^"\\]|\\.)*"$/.test(phrase)) return phrase;
	if (PHRASE_SPECIALS.test(phrase)) {
		return `"${phrase.replace(/([\\"])/g, '\\$1')}"`;
	}
	return phrase;
}

/**
 * Quote the display name of one `Name <address>` where it needs it. A bare
 * address, or one with no name, comes back unchanged.
 */
export function quoteDisplayName(address: string): string {
	// The last '<', because the name itself may contain one.
	const lt = address.lastIndexOf('<');
	const name = address.slice(0, Math.max(lt, 0)).trim();
	return name === '' ? address : `${quotedPhrase(name)} ${address.slice(lt)}`;
}
