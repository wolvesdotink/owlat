/**
 * HTML entity decoding shared across content scan rules.
 *
 * The plain-text stripper (`index.ts` → `stripHtml`) and the rules that read a
 * link (`phishingUrls.ts`, `homoglyphs.ts`) judge what a browser makes of the
 * markup, so an encoded payload such as `paypal&#46;com` has to be decoded the
 * same way for all of them.
 */

/**
 * The named references that matter to these rules: the common ones, and those
 * for characters with a meaning in a URL or that a URL drops.
 */
const NAMED: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	tab: '\t',
	newline: '\n',
	shy: '\u00ad',
	period: '.',
	colon: ':',
	sol: '/',
	bsol: '\\',
	commat: '@',
};

const REFERENCE = new RegExp(
	`&(?:#(\\d+);?|#x([\\da-f]+);?|(${Object.keys(NAMED).join('|')});)`,
	'gi'
);

/** A numeric reference as a character. What is no character becomes U+FFFD, as in a browser. */
function fromCodePoint(code: number): string {
	const isCharacter = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
	return isCharacter ? String.fromCodePoint(code) : '\ufffd';
}

/**
 * Decode the named references above and every numeric one. One pass, so decoded
 * text is never decoded again. Browsers read a numeric reference without its
 * semicolon too.
 */
export function decodeHtmlEntities(s: string): string {
	return s.replace(REFERENCE, (_m, dec?: string, hex?: string, name?: string) => {
		if (name) return NAMED[name.toLowerCase()]!;
		return fromCodePoint(dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16));
	});
}
