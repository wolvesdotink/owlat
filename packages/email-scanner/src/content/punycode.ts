/**
 * The decoding half of Punycode (RFC 3492), for the `xn--` labels of a domain.
 * Written out here because the package runs in every JavaScript runtime and
 * takes no dependencies; `new URL()` only encodes.
 */

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_CODE_POINT = 0x80;
const MAX_CODE_POINT = 0x10ffff;

/** A DNS label is no longer than this, which also bounds the work per label. */
const MAX_LABEL_LENGTH = 63;

const isSurrogate = (codePoint: number) => codePoint >= 0xd800 && codePoint <= 0xdfff;

function adaptBias(delta: number, length: number, isFirst: boolean): number {
	let rest = Math.floor(delta / (isFirst ? DAMP : 2));
	rest += Math.floor(rest / length);
	let bias = 0;
	for (; rest > ((BASE - T_MIN) * T_MAX) / 2; bias += BASE) {
		rest = Math.floor(rest / (BASE - T_MIN));
	}
	return bias + Math.floor(((BASE - T_MIN + 1) * rest) / (rest + SKEW));
}

/** The characters after `xn--`, decoded, or undefined when they encode nothing. */
function decode(encoded: string): string | undefined {
	if (/\P{ASCII}/u.test(encoded)) return undefined;
	const basicEnd = encoded.lastIndexOf('-');
	const output = basicEnd > 0 ? Array.from(encoded.slice(0, basicEnd)) : [];
	let codePoint = INITIAL_CODE_POINT;
	let bias = INITIAL_BIAS;
	let position = 0;
	let read = basicEnd > 0 ? basicEnd + 1 : 0;
	while (read < encoded.length) {
		const start = position;
		let weight = 1;
		for (let k = BASE; ; k += BASE) {
			const char = encoded[read++] ?? '';
			if (!/^[a-z0-9]$/i.test(char)) return undefined;
			const digit = /\d/.test(char) ? Number(char) + 26 : parseInt(char, BASE) - 10;
			position += digit * weight;
			const threshold = Math.min(Math.max(k - bias, T_MIN), T_MAX);
			if (digit < threshold) break;
			weight *= BASE - threshold;
		}
		const length = output.length + 1;
		bias = adaptBias(position - start, length, start === 0);
		codePoint += Math.floor(position / length);
		if (codePoint > MAX_CODE_POINT || isSurrogate(codePoint)) return undefined;
		position %= length;
		output.splice(position++, 0, String.fromCodePoint(codePoint));
	}
	return output.join('');
}

/**
 * A domain label as people read it: `xn--mller-kva` is `müller`. A label that is
 * not Punycode, or not valid Punycode, stays as it is.
 */
export function decodeLabel(label: string): string {
	if (label.length > MAX_LABEL_LENGTH || !/^xn--/i.test(label)) return label;
	return decode(label.slice('xn--'.length)) || label;
}
