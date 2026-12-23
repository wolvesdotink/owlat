/**
 * Streaming dot-stuffing encoder for the SMTP `DATA` payload (RFC 5321 §4.5.2).
 *
 * Three jobs, done in one pass so it is safe for multi-megabyte bodies:
 *   1. Newline normalisation — bare LF and bare CR are promoted to CRLF, so the
 *      wire form uses CRLF line endings exclusively.
 *   2. Dot-stuffing — a line that begins with `.` gets an extra leading `.`, so
 *      it can never be mistaken for the end-of-data marker.
 *   3. Termination — the payload is closed with `<CRLF>.<CRLF>`; if the body did
 *      not already end on a line boundary, a CRLF is inserted first.
 *
 * The encoder is a byte-level state machine and is chunk-boundary safe: feeding
 * a body split at any offset produces byte-identical output to feeding it whole
 * (a CR that lands at the end of one chunk is held until the next chunk decides
 * whether it was a CRLF pair or a lone CR).
 */

const CR = 0x0d;
const LF = 0x0a;
const DOT = 0x2e;

const CRLF_BYTES = Buffer.from('\r\n');
const CR_BYTE = Buffer.from('\r');
const LF_BYTE = Buffer.from('\n');
const DOT_BYTE = Buffer.from('.');
const TERMINATOR = Buffer.from('.\r\n');

export class DotStuffEncoder {
	private atLineStart = true;
	private sawCr = false;
	private finished = false;

	/** Encode one chunk of body bytes, returning the encoded output so far. */
	transform(chunk: Buffer): Buffer {
		if (this.finished) {
			throw new Error('DotStuffEncoder.transform called after final()');
		}
		const n = chunk.length;
		if (n === 0) return Buffer.alloc(0);
		// Mail is nearly always CRLF-terminated already, so the output is the
		// input with a few bytes added: copy the untouched stretches whole, and
		// break one only where a byte has to be added.
		const parts: Buffer[] = [];
		let copied = 0;
		let i = 0;
		const insertAt = (at: number, bytes: Buffer): void => {
			if (at > copied) parts.push(chunk.subarray(copied, at));
			parts.push(bytes);
			copied = at;
		};
		if (this.sawCr) {
			// A CR was held back: it always closes a line. An LF that starts this
			// chunk completes the pair.
			this.sawCr = false;
			parts.push(CRLF_BYTES);
			if (chunk[0] === LF) {
				i = 1;
				copied = 1;
			}
			this.atLineStart = true;
		}
		while (i < n) {
			if (this.atLineStart && chunk[i] === DOT) insertAt(i, DOT_BYTE);
			// The rest of the line, up to the byte that ends it.
			while (i < n && chunk[i] !== LF && chunk[i] !== CR) i++;
			if (i === n) {
				this.atLineStart = false;
				break;
			}
			this.atLineStart = true;
			if (chunk[i] === LF) {
				insertAt(i, CR_BYTE);
				i += 1;
			} else if (i + 1 === n) {
				// The next chunk decides whether this CR is half of a pair.
				if (i > copied) parts.push(chunk.subarray(copied, i));
				copied = n;
				this.sawCr = true;
				break;
			} else if (chunk[i + 1] === LF) {
				i += 2;
			} else {
				insertAt(i + 1, LF_BYTE);
				i += 1;
			}
		}
		if (copied < n) parts.push(chunk.subarray(copied, n));
		return Buffer.concat(parts);
	}

	/** Flush any held CR, close the final line, and emit the terminator. */
	final(): Buffer {
		if (this.finished) {
			throw new Error('DotStuffEncoder.final called twice');
		}
		this.finished = true;
		const parts: Buffer[] = [];
		if (this.sawCr) {
			this.sawCr = false;
			parts.push(CRLF_BYTES);
			this.atLineStart = true;
		}
		if (!this.atLineStart) {
			// Body did not end on a line boundary — add one before the marker.
			parts.push(CRLF_BYTES);
			this.atLineStart = true;
		}
		parts.push(TERMINATOR);
		return Buffer.concat(parts);
	}
}

/**
 * Convenience one-shot: dot-stuff and terminate a whole body buffer or string.
 * Equivalent to feeding the whole body to a {@link DotStuffEncoder} then
 * calling `final()`.
 */
export function dotStuffMessage(body: Buffer | string): Buffer {
	const encoder = new DotStuffEncoder();
	const input = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
	const encoded = encoder.transform(input);
	const terminator = encoder.final();
	return Buffer.concat([encoded, terminator]);
}
