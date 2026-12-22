/**
 * Which octets of a message a FETCH part number names (RFC 3501 §6.4.5).
 *
 * Parts count from 1 inside their multipart, and the numbers join with dots
 * (`2.1`). A message that is not multipart has the single part `1`, its text.
 * A `message/rfc822` part holds a message of its own, whose parts continue the
 * number. A part goes out as it is stored, still in its transfer encoding.
 *
 * Every result is a view into the message, never a copy.
 */

import type { MimeNode } from '@owlat/mail-message/parse/body';
import { type LocatedTree, locateMimeTree } from '@owlat/mail-message/parse/locate';

/**
 * Forwarded messages inside one another that a part number may pass through.
 * Each one costs a scan of everything it holds, so a message built of nothing
 * but nested forwards would otherwise cost its size squared.
 */
const MAX_NESTED_MESSAGES = 20;

/** A whole message, the top one or a forwarded one, with its parts located. */
interface Message {
	readonly raw: Buffer;
	readonly tree: LocatedTree;
	/** The forwarded messages looked into so far, by the part that holds them. */
	readonly forwarded: Map<MimeNode, Message>;
}

/** The octets of one part, header block and body apart. */
export interface BodyPart {
	/** The part's header block with its closing blank line. */
	readonly header: Buffer;
	readonly body: Buffer;
	/** The part is itself a message, so its body has a header and a text. */
	readonly isMessage: boolean;
}

/**
 * Located parts by raw message. A client reads a large part in many chunks, and
 * the partial-read cache answers them all with the same Buffer, so the scan
 * runs once per message and goes when the bytes do.
 */
const messages = new WeakMap<Buffer, Message>();

function locate(raw: Buffer): Message {
	return { raw, tree: locateMimeTree(raw), forwarded: new Map() };
}

function topMessage(raw: Buffer): Message {
	let message = messages.get(raw);
	if (!message) {
		message = locate(raw);
		messages.set(raw, message);
	}
	return message;
}

function forwardedMessage(outer: Message, node: MimeNode): Message {
	let message = outer.forwarded.get(node);
	if (!message) {
		message = locate(partOctets(outer, node).body);
		outer.forwarded.set(node, message);
	}
	return message;
}

function isMessagePart(node: MimeNode): boolean {
	const type = node.contentType.value;
	return type === 'message/rfc822' || type === 'message/global';
}

function partOctets(message: Message, node: MimeNode): BodyPart {
	const range = message.tree.segments.get(node);
	const octets = range ? message.raw.subarray(range.start, range.end) : Buffer.alloc(0);
	const { header, text } = splitHeaderText(octets);
	return { header, body: text, isMessage: isMessagePart(node) };
}

/** The part `numbers` names, outermost first, or null when there is none. */
export function findBodyPart(raw: Buffer, numbers: readonly number[]): BodyPart | null {
	let message = topMessage(raw);
	let node = message.tree.root;
	let nested = 0;
	for (const [i, number] of numbers.entries()) {
		if (i > 0 && isMessagePart(node)) {
			nested += 1;
			if (nested > MAX_NESTED_MESSAGES) return null;
			message = forwardedMessage(message, node);
			node = message.tree.root;
		} else if (i > 0 && !node.isMultipart) {
			return null;
		}
		if (node.isMultipart) {
			const child = node.children[number - 1];
			if (!child) return null;
			node = child;
		} else if (number !== 1) {
			return null;
		}
	}
	return partOctets(message, node);
}

/**
 * Split raw RFC822 bytes into the header block and the text body. The
 * header block includes the terminating blank line (CRLF CRLF or LF LF).
 * If no blank line is found the whole message is treated as the header
 * and the text is empty (matching how servers report a header-only blob).
 * Octets that start with a blank line have no header fields (a part may
 * leave them all out, RFC 2046 §5.1).
 *
 * Operates on raw octets (a `Buffer`): the message body is arbitrary
 * 8-bit/binary MIME, so slicing must happen at byte offsets, never on a
 * lossily-decoded UTF-16 string. `subarray` returns a view (no copy) into
 * the same backing store.
 */
export function splitHeaderText(raw: Buffer): { header: Buffer; text: Buffer } {
	const at = textStart(raw);
	return { header: raw.subarray(0, at), text: raw.subarray(at) };
}

function textStart(raw: Buffer): number {
	if (raw[0] === 0x0a) return 1;
	if (raw[0] === 0x0d && raw[1] === 0x0a) return 2;
	const crlf = raw.indexOf('\r\n\r\n');
	if (crlf !== -1) return crlf + 4;
	const lf = raw.indexOf('\n\n');
	return lf !== -1 ? lf + 2 : raw.length;
}
