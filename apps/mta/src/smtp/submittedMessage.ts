/**
 * The message an SMTP client submitted, made ready to send as its author wrote
 * it. Headers, parts and text stay the client's. What changes is only what must
 * not reach a recipient (Bcc, fields that speak for this server or for another
 * sender), what a message cannot go out without (Message-ID, a visible
 * destination field; the sender adds a missing Date), and 8-bit text: the SMTP
 * client does not negotiate 8BITMIME, so a relay on the way could refuse it or
 * rewrite it and break the DKIM signature.
 */

import { domainToASCII } from 'node:url';
import {
	addressFieldList,
	encodeAddressHeader,
	formatAddress,
	parseAddressObject,
	partFilename,
	quotedPrintableEncode,
	walkLeaves,
	type MimeNode,
} from '@owlat/mail-message';
import { encodeHeaderValue, encodeWords } from '@owlat/mail-message/compose/headers';
import { bodyLeafKind } from '@owlat/mail-message/parse/body';
import { decodeRawHeaderValue, headerBytesToText } from '@owlat/mail-message/parse/headers';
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

/**
 * Fields that never leave with a submitted message. Bcc would name hidden
 * recipients. Return-Path, the tracing and the complaint-feedback fields are
 * ours to write, and a Sender is an identity nobody checked: mail readers show
 * it next to the From address.
 */
const WITHHELD_FIELD = /^(?:bcc|resent-bcc|return-path|sender|cfbl-.*|x-owlat-.*)$/;

const ADDRESS_FIELD = /^(?:from|to|cc|reply-to|disposition-notification-to|resent-.*)$/;

const NON_ASCII = /[\x80-\xff]/;
const BASE64 = /^\s*base64/i;
const NOT_BASE64 = /[^A-Za-z0-9+/=]+/g;
const CTE_FIELD = /^content-transfer-encoding[ \t]*:.*\r\n(?:[ \t].*\r\n)*/gim;
const CONTENT_TYPE_FIELD = /^content-type[ \t]*:.*\r\n(?:[ \t].*\r\n)*/im;

export interface SubmittedPart {
	filename: string;
	bytes: Buffer;
}

export type SubmittedMessage =
	| { ok: true; fromAddress: string; bytes: Buffer; files: () => Iterable<SubmittedPart> }
	| { ok: false; error: string };

/**
 * `id` has to be the same for every retry and recipient of one submission: it
 * becomes the Message-ID of a message that has none.
 */
export function prepareSubmittedMessage(message: Buffer, id: string): SubmittedMessage {
	// DKIM signs these bytes and the SMTP client sends only CRLF line ends, so a
	// bare CR or LF left in here would break the signature.
	const raw = Buffer.from(message.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n'), 'latin1');
	const tree = locateMimeTree(raw);
	if (tree.truncated) return { ok: false, error: 'The message has too many parts' };

	const binary = withSevenBitParts(raw, tree).toString('latin1');
	const headerEnd = binary.search(/\r\n(?:\r\n|$)/);
	const header = headerEnd === -1 ? binary : binary.slice(0, headerEnd);
	const fields = header.split(/\r\n(?![ \t])/).flatMap(outgoingField);
	const has = (...names: string[]) => fields.some((field) => names.includes(field.name));
	const from = fields.find((field) => field.name === 'from');
	const mailbox = from && addressFieldList(parseAddressObject(from.value))[0]?.address;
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
	// A parameter of a Content-* field cannot be an encoded word.
	if (!NON_ASCII.test(value) || name.startsWith('content-')) {
		return [{ name, value, line: `${label}:${value}` }];
	}
	const encoded = ADDRESS_FIELD.test(name)
		? encodeNames(value)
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
	const nameAddr = /^([^<>]*)<([^<>\s@]+@[^<>\s@]+)>\s*$/.exec(value);
	const parsed = parseAddressObject(value);
	const [mailbox, ...others] = parsed.value;
	if (!nameAddr || !mailbox || others.length > 0 || mailbox.group) return value;
	if (!dmarcFromIdentity(parsed, [headerBytesToText(value)]).invalid) return value;
	const name = decodeRawHeaderValue(nameAddr[1] ?? '').replace(/["\\]/g, '');
	const quoted = encodeAddressHeader([formatAddress({ name, address: mailbox.address })]);
	return ` ${Buffer.from(quoted, 'utf8').toString('latin1')}`;
}

/**
 * An address field with its 8-bit names and comments as encoded words. They are
 * replaced in place, so a list of any length keeps every address. An address
 * itself has no encoded form and stays.
 */
function encodeNames(value: string): string {
	return value.replace(
		/(?:"(?:[^"\\]|\\[^])*(?:"|\\?$)|[^<>(),;:"@])+/g,
		(phrase: string, offset: number) => {
			const isAddress = value[offset - 1] === '@' || value[offset + phrase.length] === '@';
			if (isAddress || !NON_ASCII.test(phrase)) return phrase;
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
	const visit = (node: MimeNode) => {
		const { value } = node.contentType;
		// A signature covers the exact bytes of the part next to it.
		if (value === 'multipart/signed') return;
		for (const child of node.children) visit(child);
		const located = tree.bodies.get(node);
		const segment = tree.segments.get(node);
		if (!located || !segment) return;
		// A part that starts with a blank line has no header: it is all body, and
		// what the parser read as its header is text.
		const isBare = raw.toString('latin1', segment.start, segment.start + 2) === '\r\n';
		// RFC 2046 allows neither a multipart nor an attached message to be encoded.
		if (!isBare && /^(?:multipart|message)\//.test(value)) return;
		const bodyStart = isBare ? segment.start + 2 : located.start;
		const bytes = raw.subarray(bodyStart, located.end);
		if (isSevenBit(bytes)) return;
		const { cte, charset, encoded } = encodeBody(
			isBare ? '' : (node.headers.last('content-transfer-encoding') ?? ''),
			bytes
		);
		let header = raw.toString('latin1', segment.start, bodyStart).replace(CTE_FIELD, '');
		// Without a MIME header the recipient would show the encoded text as it is,
		// and without a charset would read it as ASCII.
		if (node === tree.root && !node.headers.last('mime-version')) {
			header = `MIME-Version: 1.0\r\n${header}`;
		}
		if (charset && (isBare || !node.headers.last('content-type'))) {
			header = `Content-Type: text/plain; charset=${charset}\r\n${header}`;
		} else if (charset && value.startsWith('text/') && !node.contentType.params['charset']) {
			header = header.replace(
				CONTENT_TYPE_FIELD,
				(field) => `${field.replace(/[;\s]+$/, '')};\r\n charset=${charset}\r\n`
			);
		}
		chunks.push(
			raw.subarray(copied, segment.start),
			Buffer.from(`Content-Transfer-Encoding: ${cte}\r\n${header}${encoded}`, 'latin1')
		);
		copied = located.end;
	};
	visit(tree.root);
	return chunks.length === 0 ? raw : Buffer.concat([...chunks, raw.subarray(copied)]);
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
	const binary = bytes.toString('latin1');
	if (BASE64.test(encoding)) {
		return { cte: 'base64', encoded: base64Lines(binary.replace(NOT_BASE64, '')) };
	}
	if (/^\s*quoted-printable/i.test(encoding)) {
		const ascii = binary.replace(
			/[\x80-\xff]/g,
			(byte) => `=${byte.charCodeAt(0).toString(16).toUpperCase()}`
		);
		const encoded = ascii.replace(/[^\r\n]{77,}/g, (line) =>
			(line.match(/(?:=[0-9A-F]{2}|.){1,25}/gi) ?? []).join('=\r\n')
		);
		return { cte: 'quoted-printable', encoded };
	}
	const text = bytes.toString('utf8');
	if (!Buffer.from(text, 'utf8').equals(bytes)) {
		return { cte: 'base64', encoded: base64Lines(bytes.toString('base64')) };
	}
	return {
		cte: 'quoted-printable',
		...(NON_ASCII.test(binary) ? { charset: 'utf-8' } : {}),
		encoded: quotedPrintableEncode(text),
	};
}

function base64Lines(base64: string): string {
	return base64.replace(/.{76}(?=.)/g, '$&\r\n');
}

/**
 * A part's content for the file check. Base64 is read as mail clients read it,
 * past stray characters and padding in the middle: a strict decoder would find
 * nothing in a damaged part that still opens for the recipient.
 */
function decodePart(raw: Buffer, tree: LocatedTree, leaf: MimeNode): Buffer {
	const body = tree.bodies.get(leaf);
	if (!body) return Buffer.alloc(0);
	const encoding = leaf.headers.last('content-transfer-encoding');
	if (BASE64.test(encoding ?? '')) {
		const runs = raw.toString('latin1', body.start, body.end).replace(NOT_BASE64, '').split(/=+/);
		return Buffer.concat(runs.map((run) => Buffer.from(run, 'base64')));
	}
	return Buffer.from(decodeLocated(raw, body, encoding, decodedLength(raw, body, encoding)).buffer);
}

/** Every part that is not a text or HTML body, decoded one at a time. */
function* submittedFiles(raw: Buffer, tree: LocatedTree): Iterable<SubmittedPart> {
	const leaves: MimeNode[] = [];
	walkLeaves(tree.root, (leaf) => {
		if (bodyLeafKind(leaf) === null) leaves.push(leaf);
	});
	for (const leaf of leaves) {
		yield { filename: partFilename(leaf), bytes: decodePart(raw, tree, leaf) };
	}
}
