/**
 * The message an SMTP client submitted, made ready to send as its author wrote
 * it. Headers, parts and text stay the client's. What changes is only what must
 * not reach a recipient (Bcc, fields that speak for this server or for another
 * sender), what a message cannot go out without (Message-ID, a visible
 * destination field; the sender adds a missing Date), and 8-bit text: the SMTP
 * client does not negotiate 8BITMIME, so a relay on the way could refuse it or
 * rewrite it and break the DKIM signature.
 */

import { isAscii, isUtf8 } from 'node:buffer';
import { domainToASCII } from 'node:url';
import {
	addressFieldList,
	encodeAddressHeader,
	formatAddress,
	parseAddressObject,
	partFilename,
	quotedPrintableEncode,
	type MimeNode,
} from '@owlat/mail-message';
import {
	encodeHeaderValue,
	encodeWords,
	foldMsgIdList,
	idnNormalizeAddress,
} from '@owlat/mail-message/compose/headers';
import { bodyLeafKind, MAX_MIME_PARTS } from '@owlat/mail-message/parse/body';
import { decodeCharset } from '@owlat/mail-message/parse/charset';
import {
	decodeHeaderValue,
	decodeRawHeaderValue,
	headerBytesToText,
} from '@owlat/mail-message/parse/headers';
import {
	decodedLength,
	decodeLocated,
	locateMimeTree,
	type LocatedTree,
} from '@owlat/mail-message/parse/locate';
import { emailDomain } from '@owlat/shared/spfAlignment';
import { dmarcFromIdentity } from '../inbound/parsedAddress.js';
import { AUTHORED_HEADER_ERRORS, readAuthoredHeader } from './authoredMessage.js';

/** The longest line RFC 5322 allows, without its CRLF. */
const MAX_LINE_OCTETS = 998;

/** A longer text goes out as base64, which grows less and costs far less memory to write. */
const MAX_READABLE_BODY_BYTES = 1024 * 1024;

/**
 * Fields that never leave with a submitted message. Bcc would name hidden
 * recipients. Return-Path, the tracing and the complaint-feedback fields are
 * ours to write, and a Sender is an identity nobody checked: mail readers show
 * it next to the From address.
 */
const WITHHELD_FIELD = /^(?:bcc|resent-bcc|return-path|sender|cfbl-.*|x-owlat-.*)$/;

const ADDRESS_FIELD = /^(?:from|to|cc|reply-to|disposition-notification-to|resent-.*)$/;

const MESSAGE_ID_FIELD = /^(?:(?:resent-)?message-id|in-reply-to|references|content-id)$/;

/** Fields whose parameters may hold a file name. */
const PARAMETER_FIELD = /^content-(?:type|disposition)$/;

const NON_ASCII = /[\x80-\xff]/;
const BASE64 = /^\s*base64/i;
const QUOTED_PRINTABLE = /^\s*quoted-printable/i;
const NOT_BASE64 = /[^A-Za-z0-9+/=]+/g;
const CTE_FIELD = /^content-transfer-encoding[ \t]*:.*\r\n(?:[ \t].*\r\n)*/gim;
const MEDIA_TYPE = /^content-type[ \t]*:\s*[^\s;]+/im;

/** Messages attached to one another, the submitted one not counted. Each level is read again. */
const MAX_MESSAGE_DEPTH = 10;

const TOO_MANY_PARTS = 'The message has too many parts';

export interface SubmittedPart {
	filename: string;
	bytes: Buffer;
	/** Why neither it nor what follows can be checked. */
	error?: string;
}

export type SubmittedMessage =
	| {
			ok: true;
			fromAddress: string;
			bytes: Buffer;
			text?: string;
			html?: string;
			files: () => Iterable<SubmittedPart>;
	  }
	| { ok: false; error: string };

/**
 * The bytes every reader of one submission has to use, so that the message that
 * is checked is the message that is sent. DKIM signs these bytes and the SMTP
 * client sends only CRLF line ends, so a bare CR or LF would break the
 * signature. Blank lines before the header would end it before its first field.
 */
export function normalizeSubmission(message: Buffer): Buffer {
	const binary = message.toString('latin1').replace(/^[\r\n]+/, '');
	return Buffer.from(binary.replace(/\r\n|\r|\n/g, '\r\n'), 'latin1');
}

/**
 * `raw` comes from {@link normalizeSubmission}.
 * `id` has to be the same for every retry and recipient of one submission: it
 * becomes the Message-ID of a message that has none.
 */
export function prepareSubmittedMessage(raw: Buffer, id: string): SubmittedMessage {
	const tree = locateMimeTree(raw);
	if (tree.truncated) return { ok: false, error: TOO_MANY_PARTS };

	const binary = withSevenBitParts(raw, tree).toString('latin1');
	const headerEnd = binary.search(/\r\n(?:\r\n|$)/);
	const header = headerEnd === -1 ? binary : binary.slice(0, headerEnd);
	const fields = header.split(/\r\n(?![ \t])/).flatMap(outgoingField);
	const has = (...names: string[]) => fields.some((field) => names.includes(field.name));
	const from = fields.find((field) => field.name === 'from');
	const mailbox =
		from && addressFieldList(parseAddressObject(headerBytesToText(from.value)))[0]?.address;
	const domain = domainToASCII(emailDomain(mailbox ?? ''));
	const added = [
		...(has('message-id') || !domain ? [] : [`Message-ID: <${id}@${domain}>`]),
		...(has('to', 'cc') ? [] : ['To: undisclosed-recipients:;']),
	];
	const bytes = Buffer.from(
		`${[...added, ...fields.map((field) => field.line)].join('\r\n')}\r\n\r\n` +
			(headerEnd === -1 ? '' : binary.slice(headerEnd + 4)),
		'latin1'
	);

	const authored = readAuthoredHeader(bytes);
	if (!authored.ok) return { ok: false, error: AUTHORED_HEADER_ERRORS[authored.error] };
	return {
		ok: true,
		fromAddress: authored.fromAddress.toLowerCase(),
		bytes,
		...submittedBodies(raw, tree),
		files: () => submittedFiles(raw, tree),
	};
}

/** One header field as it goes out, or nothing when it is withheld or no field at all. */
function outgoingField(field: string): { name: string; value: string; line: string }[] {
	const match = /^([!-9;-~]+)[ \t]*:([^]*)$/.exec(field);
	if (!match) return [];
	const [, label = '', original = ''] = match;
	const name = label.toLowerCase();
	if (WITHHELD_FIELD.test(name)) return [];
	const value = name === 'from' ? withQuotedName(original) : original;
	if (!NON_ASCII.test(value)) return [{ name, value, line: `${label}:${value}` }];
	if (MESSAGE_ID_FIELD.test(name)) {
		// An id has no encoded form: its domain goes out in punycode, and one that is
		// still not ASCII is left out.
		const ids = (headerBytesToText(value).match(/<[^<>]*>/g) ?? []).map(idnNormalizeAddress);
		const kept = foldMsgIdList(ids.join(' '), label.length + 2);
		return kept ? [{ name, value: kept, line: `${label}: ${kept}` }] : [];
	}
	const encoded = ADDRESS_FIELD.test(name)
		? encodeNames(value)
		: PARAMETER_FIELD.test(name)
			? encodeParameters(value)
			: ` ${encodeHeaderValue(decodeRawHeaderValue(value), label.length + 2)}`;
	return [{ name, value, line: `${label}:${encoded}` }];
}

/**
 * A From whose name needs quotes and has none, such as `Acme, Inc. <a@example.com>`
 * or `a@example.com <a@example.com>`. Mail clients send these, and they name one
 * mailbox, so the name gets its quotes. A From that names several stays as it is
 * and is refused later.
 */
function withQuotedName(value: string): string {
	const text = headerBytesToText(value);
	const nameAddr = /^([^<>]*)<[^<>\s@]+@[^<>\s@]+>\s*$/.exec(text);
	const parsed = parseAddressObject(text);
	const [mailbox, ...others] = parsed.value;
	if (!nameAddr || !mailbox || others.length > 0 || mailbox.group) return value;
	if (!dmarcFromIdentity(parsed, [text]).invalid) return value;
	const name = decodeHeaderValue(nameAddr[1] ?? '').replace(/["\\]/g, '');
	const quoted = encodeAddressHeader([formatAddress({ name, address: mailbox.address })]);
	return ` ${Buffer.from(quoted, 'utf8').toString('latin1')}`;
}

/**
 * A Content-Type or Content-Disposition with its 8-bit parameters in the RFC 2231
 * form, since a parameter cannot be an encoded word.
 */
function encodeParameters(value: string): string {
	return value
		.replace(
			/([^\s;="*]+)=("(?:[^"\\]|\\[^])*"|[^\s;"]+)/g,
			(parameter: string, attribute: string, quoted: string) => {
				if (!NON_ASCII.test(quoted)) return parameter;
				// The client wrote the RFC 2231 form as well, which readers prefer.
				if (value.toLowerCase().includes(`${attribute.toLowerCase()}*`)) {
					return parameter.replace(/[\x80-\xff]+/g, '_');
				}
				const text = quoted
					.replace(/^"|"$/g, '')
					.replace(/\r\n(?=[ \t])/g, '')
					.replace(/\\([^])/g, '$1');
				return `${attribute}*=UTF-8''${percentEncode(Buffer.from(headerBytesToText(text)))}`;
			}
		)
		.replace(/[\x80-\xff]/g, (byte) => percentEncode(Buffer.from(byte, 'latin1')));
}

function percentEncode(bytes: Buffer): string {
	return bytes
		.toString('latin1')
		.replace(
			/[^A-Za-z0-9._-]/g,
			(byte) => `%${byte.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
		);
}

/**
 * An address field with its 8-bit names and comments as encoded words and its
 * domains in punycode. They are replaced in place, so a list of any length keeps
 * every address. The part before the @ has no encoded form and stays: only a
 * server with SMTPUTF8 is given such a message.
 */
function encodeNames(value: string): string {
	return value.replace(
		/(?:"(?:[^"\\]|\\[^])*(?:"|\\?$)|[^<>(),;:"@])+/g,
		(phrase: string, offset: number) => {
			if (!NON_ASCII.test(phrase) || value[offset + phrase.length] === '@') return phrase;
			if (value[offset - 1] === '@') {
				return phrase.replace(
					/[^\s]+/,
					(domain) => domainToASCII(headerBytesToText(domain)) || domain
				);
			}
			const text = phrase.replace(/"((?:[^"\\]|\\[^])*)(?:"|\\?$)/g, (_quoted, inner: string) =>
				inner.replace(/\\([^])/g, '$1')
			);
			const before = offset === 0 ? ' ' : '\r\n ';
			const after = /[ \t\r\n]$/.test(phrase) ? ' ' : '';
			return `${before}${encodeWords(decodeRawHeaderValue(text)).join('\r\n ')}${after}`;
		}
	);
}

/** The message with every 8-bit or over-long body encoded for a 7-bit transport. */
function withSevenBitParts(raw: Buffer, tree: LocatedTree): Buffer {
	const chunks: Buffer[] = [];
	let copied = 0;
	const visit = (node: MimeNode, isInDigest: boolean) => {
		const { value } = node.contentType;
		const bare = bareBody(raw, tree, node);
		// Undeclared parts of a digest are attached messages, which stay as they are.
		if (isInDigest && (bare || !node.headers.last('content-type'))) return;
		// A signature covers the exact bytes of the part next to it.
		if (!bare && value === 'multipart/signed') return;
		if (!bare) for (const child of node.children) visit(child, value === 'multipart/digest');
		const segment = tree.segments.get(node);
		const body = bare ?? tree.bodies.get(node);
		if (!segment || !body) return;
		// RFC 2046 allows neither a multipart nor an attached message to be encoded.
		if (!bare && /^(?:multipart|message)\//.test(value)) return;
		const bytes = raw.subarray(body.start, body.end);
		if (isSevenBit(bytes)) return;
		const { cte, charset, encoded } = encodeBody(
			bare ? '' : (node.headers.last('content-transfer-encoding') ?? ''),
			bytes
		);
		let header = raw.toString('latin1', segment.start, body.start).replace(CTE_FIELD, '');
		// Without a MIME header the recipient would show the encoded text as it is,
		// and without a charset would read it as ASCII.
		if (node === tree.root && !node.headers.last('mime-version')) {
			header = `MIME-Version: 1.0\r\n${header}`;
		}
		if (charset && (bare || !node.headers.last('content-type'))) {
			header = `Content-Type: text/plain; charset=${charset}\r\n${header}`;
		} else if (charset && value.startsWith('text/') && !node.contentType.params['charset']) {
			header = header.replace(MEDIA_TYPE, `$&; charset=${charset}`);
		}
		chunks.push(
			raw.subarray(copied, segment.start),
			Buffer.from(`Content-Transfer-Encoding: ${cte}\r\n${header}${encoded}`, 'latin1')
		);
		copied = body.end;
	};
	visit(tree.root, false);
	return chunks.length === 0 ? raw : Buffer.concat([...chunks, raw.subarray(copied)]);
}

/**
 * The body of a part that starts with a blank line. Such a part has no header:
 * by RFC 2046 all of it is text (in a digest an attached message), also the
 * lines the parser reads as its header.
 */
function bareBody(raw: Buffer, tree: LocatedTree, node: MimeNode) {
	const segment = tree.segments.get(node);
	if (!segment || segment.end < segment.start + 2) return undefined;
	const isBare = raw[segment.start] === 0x0d && raw[segment.start + 1] === 0x0a;
	return isBare ? { start: segment.start + 2, end: segment.end } : undefined;
}

function isSevenBit(bytes: Buffer): boolean {
	let lineStart = 0;
	for (let i = 0; i <= bytes.length; i++) {
		if (i === bytes.length || bytes[i] === 0x0a) {
			const end = bytes[i - 1] === 0x0d ? i - 1 : i;
			if (end - lineStart > MAX_LINE_OCTETS) return false;
			lineStart = i + 1;
		} else if (bytes[i]! > 0x7f) {
			return false;
		}
	}
	return true;
}

/**
 * A body for a 7-bit transport. One that is base64 or quoted-printable already
 * only gets shorter lines: decoding it here could lose what the recipient's
 * reader would still have read.
 */
function encodeBody(
	encoding: string,
	bytes: Buffer
): { cte: string; charset?: string; encoded: string } {
	if (BASE64.test(encoding)) {
		const base64 = bytes.toString('latin1').replace(NOT_BASE64, '');
		return { cte: 'base64', encoded: base64Lines(base64) };
	}
	if (QUOTED_PRINTABLE.test(encoding)) {
		return { cte: 'quoted-printable', encoded: shortQuotedPrintable(bytes) };
	}
	const isUtf8Text = isUtf8(bytes);
	const charset = isUtf8Text && !isAscii(bytes) ? { charset: 'utf-8' } : {};
	return isUtf8Text && bytes.length <= MAX_READABLE_BODY_BYTES
		? {
				cte: 'quoted-printable',
				...charset,
				encoded: quotedPrintableEncode(bytes.toString('utf8')),
			}
		: { cte: 'base64', ...charset, encoded: base64Lines(bytes.toString('base64')) };
}

/**
 * Quoted-printable with soft breaks in its over-long lines and its raw 8-bit
 * bytes escaped. One pass into one buffer, because a body can be 25 MiB of them.
 */
function shortQuotedPrintable(bytes: Buffer): string {
	// An escape is three bytes, and a soft break of three follows at least 73.
	const out = Buffer.alloc(bytes.length * 4 + 3);
	let length = 0;
	let column = 0;
	for (let i = 0; i < bytes.length;) {
		const byte = bytes[i]!;
		const isLineEnd = byte === 0x0d || byte === 0x0a;
		const isEscape = byte === 0x3d && isHexDigit(bytes[i + 1]) && isHexDigit(bytes[i + 2]);
		const isSoftBreak = byte === 0x3d && bytes[i + 1] === 0x0d;
		const width = isEscape || byte > 0x7f ? 3 : 1;
		if (!isLineEnd && !isSoftBreak && column + width > 75) {
			out[length++] = 0x3d;
			out[length++] = 0x0d;
			out[length++] = 0x0a;
			column = 0;
		}
		if (byte > 0x7f) {
			out[length++] = 0x3d;
			out[length++] = HEX_DIGITS[byte >> 4]!;
			out[length++] = HEX_DIGITS[byte & 0x0f]!;
			i += 1;
		} else {
			for (const end = i + width; i < end; i++) out[length++] = bytes[i]!;
		}
		column = isLineEnd ? 0 : column + width;
	}
	return out.toString('latin1', 0, length);
}

const HEX_DIGITS = Buffer.from('0123456789ABCDEF');

function isHexDigit(byte: number | undefined): boolean {
	if (byte === undefined) return false;
	const upper = byte > 0x60 ? byte - 0x20 : byte;
	return HEX_DIGITS.includes(upper);
}

function base64Lines(base64: string): string {
	return base64.replace(/.{76}(?=.)/g, '$&\r\n');
}

/**
 * A part's content for the checks. Base64 is read as mail clients read it, past
 * stray characters and padding in the middle: a strict decoder would find
 * nothing in a damaged part that still opens for the recipient.
 */
function decodePart(raw: Buffer, tree: LocatedTree, leaf: MimeNode, isMessage = false): Buffer {
	const body = tree.bodies.get(leaf);
	if (!body) return Buffer.alloc(0);
	const encoding = leaf.headers.last('content-transfer-encoding');
	if (BASE64.test(encoding ?? '')) return decodeBase64(raw.subarray(body.start, body.end));
	// A message stays as it is, without a copy of it for each level it is attached at.
	if (isMessage && !QUOTED_PRINTABLE.test(encoding ?? ''))
		return raw.subarray(body.start, body.end);
	return Buffer.from(decodeLocated(raw, body, encoding, decodedLength(raw, body, encoding)).buffer);
}

const SEXTETS = new Uint8Array(256).fill(0xff);
for (const [value, char] of Buffer.from(
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
).entries()) {
	SEXTETS[char] = value;
}
const PADDING = 0x3d;

/** One pass into one buffer: a sender picks how many padded runs a body has. */
function decodeBase64(encoded: Buffer): Buffer {
	const out = Buffer.alloc(Math.ceil((encoded.length * 3) / 4));
	let length = 0;
	let bits = 0;
	let pending = 0;
	for (const byte of encoded) {
		const sextet = SEXTETS[byte]!;
		if (sextet !== 0xff) {
			pending = ((pending << 6) | sextet) & 0xffff;
			bits += 6;
			if (bits >= 8) {
				bits -= 8;
				out[length++] = pending >> bits;
			}
		} else if (byte === PADDING) {
			bits = 0;
		}
	}
	return out.subarray(0, length);
}

/**
 * The text and HTML a recipient can read, for content screening. A part without
 * a header counts twice: whole, as RFC 2046 reads it, and as the parser reads
 * it, because a recipient's reader may do either.
 */
function submittedBodies(raw: Buffer, tree: LocatedTree): { text?: string; html?: string } {
	const text: string[] = [];
	const html: string[] = [];
	const visit = (node: MimeNode, isInBarePart: boolean) => {
		// The parts inside one are in its text already.
		const bare = isInBarePart ? undefined : bareBody(raw, tree, node);
		if (bare) text.push(decodeText(raw.subarray(bare.start, bare.end), undefined));
		for (const child of node.children) visit(child, isInBarePart || bare !== undefined);
		const kind = node.isMultipart ? null : bodyLeafKind(node);
		if (kind === null) return;
		const decoded = decodeText(decodePart(raw, tree, node), node.contentType.params['charset']);
		(kind === 'html' ? html : text).push(decoded);
	};
	visit(tree.root, false);
	return {
		...(text.length > 0 ? { text: text.join('\n') } : {}),
		...(html.length > 0 ? { html: html.join('\n') } : {}),
	};
}

/** UTF-8 without a declared charset goes out declared as UTF-8, so it is read as that here. */
function decodeText(bytes: Buffer, charset: string | undefined): string {
	return decodeCharset(bytes, charset || (isUtf8(bytes) ? 'utf-8' : undefined));
}

/**
 * Every part that is not a text or HTML body, decoded one at a time, also those
 * in attached messages. The limits hold for all messages together: a message in
 * a message costs a read of the same bytes again.
 */
function* submittedFiles(submitted: Buffer, submittedTree: LocatedTree): Iterable<SubmittedPart> {
	const messages = [{ raw: submitted, tree: submittedTree, depth: 0 }];
	let parts = 0;
	for (let message = messages.pop(); message; message = messages.pop()) {
		const { raw, tree, depth } = message;
		for (const { leaf, isMessage } of leavesOf(raw, tree)) {
			parts++;
			if (!isMessage && bodyLeafKind(leaf) !== null) continue;
			const file = { filename: partFilename(leaf), bytes: decodePart(raw, tree, leaf, isMessage) };
			if (parts > MAX_MIME_PARTS) return yield { ...file, error: TOO_MANY_PARTS };
			yield file;
			if (!isMessage) continue;
			if (depth === MAX_MESSAGE_DEPTH) {
				return yield { ...file, error: 'The attached messages are nested too deeply' };
			}
			const start = file.bytes.findIndex((byte) => byte !== 0x0d && byte !== 0x0a);
			const attached = start > 0 ? file.bytes.subarray(start) : file.bytes;
			const attachedTree = locateMimeTree(attached);
			if (attachedTree.truncated) return yield { ...file, error: TOO_MANY_PARTS };
			messages.push({ raw: attached, tree: attachedTree, depth: depth + 1 });
		}
	}
}

/**
 * The leaves of a message, and which of them are attached messages: by their
 * type, or in a digest because they name none (RFC 2046 section 5.1.5). A digest
 * part that starts with a blank line is one too, but there the parser has read
 * the header of the message as that of the part, so the leaf is what it holds.
 */
function leavesOf(raw: Buffer, tree: LocatedTree): { leaf: MimeNode; isMessage: boolean }[] {
	const leaves: { leaf: MimeNode; isMessage: boolean }[] = [];
	const visit = (node: MimeNode, isInDigest: boolean) => {
		const { value } = node.contentType;
		if (node.children.length > 0) {
			for (const child of node.children) visit(child, value === 'multipart/digest');
			return;
		}
		const isTyped = /^\s*[^\s;]/.test(node.headers.last('content-type') ?? '');
		const isMessage =
			value === 'message/rfc822' ||
			value === 'message/global' ||
			(isInDigest && !isTyped && !bareBody(raw, tree, node));
		leaves.push({ leaf: node, isMessage });
	};
	visit(tree.root, false);
	return leaves;
}
