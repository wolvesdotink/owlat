const EQUALS = 0x3d;

/** The value of a hex digit's char code, or -1. */
function hexValue(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	const lower = code | 0x20;
	return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** Where the text goes on after any soft line breaks (`=` CRLF or `=` LF) at `at`. */
function skipSoftBreaks(s: string, at: number): number {
	let i = at;
	while (s.charCodeAt(i) === EQUALS) {
		if (s.charCodeAt(i + 1) === 0x0a) i += 2;
		else if (s.charCodeAt(i + 1) === 0x0d && s.charCodeAt(i + 2) === 0x0a) i += 3;
		else break;
	}
	return i;
}

/**
 * Quoted-printable to bytes in one pass. Mail in a non-Latin script is almost
 * all escapes, so a string per escape is a string per byte of the message. Soft
 * breaks vanish before escapes are read (an escape may be split by one), and an
 * `=` that starts neither is kept as written.
 */
export function decodeQuotedPrintable(s: string): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(s.length);
	let o = 0;
	let i = 0;
	while (i < s.length) {
		const code = s.charCodeAt(i);
		if (code !== EQUALS) {
			out[o++] = code & 0xff;
			i += 1;
			continue;
		}
		const at = skipSoftBreaks(s, i);
		if (at !== i) {
			i = at;
			continue;
		}
		const highAt = skipSoftBreaks(s, i + 1);
		const high = hexValue(s.charCodeAt(highAt));
		const lowAt = high < 0 ? highAt : skipSoftBreaks(s, highAt + 1);
		const low = high < 0 ? -1 : hexValue(s.charCodeAt(lowAt));
		if (low < 0) {
			out[o++] = EQUALS;
			i += 1;
			continue;
		}
		out[o++] = (high << 4) | low;
		i = lowAt + 1;
	}
	return out.slice(0, o);
}
