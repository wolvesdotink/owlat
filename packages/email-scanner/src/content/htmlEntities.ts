/**
 * HTML entity decoding shared across content scan rules.
 *
 * Both the plain-text stripper (`index.ts` → `stripHtml`) and the phishing
 * URL normalizer (`phishingUrls.ts` → `normalizeHref`) need to collapse the
 * common named entities back to their literal characters so encoded payloads
 * (`paypal&#46;com` decoded by the URL normalizer, `&amp;` etc. in stripped
 * text) are scanned as the operator sees them. This is the single decoder
 * both reuse for that common core.
 */

/**
 * Decode the common named HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`,
 * `&#39;`). Callers layer any extra decoding (numeric/hex references,
 * `&nbsp;` whitespace) on top as needed.
 */
export function decodeHtmlEntities(s: string): string {
	return s
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

/** The named references for characters that shape a URL, or that show nothing. */
const LINK_REFERENCES: Record<string, string> = {
	amp: '&',
	colon: ':',
	commat: '@',
	num: '#',
	period: '.',
	quest: '?',
	sol: '/',
	bsol: '\\',
	nbsp: ' ',
	Tab: '',
	NewLine: '',
	shy: '',
	zwj: '',
	zwnj: '',
	ZeroWidthSpace: '',
	NoBreak: '',
	lrm: '',
	rlm: '',
};

/**
 * A link's text or address as a browser reads it, for a check that must not miss
 * a domain written as `example&period;com`. Like a browser, it accepts a numeric
 * reference without its semicolon. Invisible characters go, so they cannot split
 * a name that looks whole to the reader.
 */
export function decodeLinkReferences(s: string): string {
	return s
		.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,14}));?/gi, (whole, dec, hex, name) => {
			if (name) return whole.endsWith(';') ? (LINK_REFERENCES[name] ?? whole) : whole;
			const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
			return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		})
		.replace(/\p{Cf}/gu, '');
}
