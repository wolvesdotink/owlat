/**
 * The message an SMTP client submitted, made ready to send as its author wrote
 * it. Headers, parts and text stay the client's. What changes is only what must
 * not reach a recipient (Bcc, fields that speak for this server or for another
 * sender), what a message cannot go out without (Message-ID, Date, a visible
 * destination field), and 8-bit text: the SMTP client does not negotiate
 * 8BITMIME, so a relay on the way could refuse it or rewrite it and break the
 * DKIM signature.
 */

import { domainToASCII } from 'node:url';
import {
	addressFieldList,
	encodeAddressHeader,
	encodeHeaderValue,
	formatAddress,
	parseAddressObject,
	partFilename,
	quotedPrintableEncode,
	walkLeaves,
	type MimeNode,
} from '@owlat/mail-message';
import { bodyLeafKind } from '@owlat/mail-message/parse/body';
import { headerBytesToText, unfold } from '@owlat/mail-message/parse/headers';
import {
	decodedLength,
	decodeLocated,
	locateMimeTree,
	type LocatedTree,
} from '@owlat/mail-message/parse/locate';
import { emailDomain } from '@owlat/shared/spfAlignment';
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
export function prepareSubmittedMessage(message: Buffer, id: string, now: Date): SubmittedMessage {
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
		...(has('date') ? [] : [`Date: ${now.toUTCString().replace(/GMT$/, '+0000')}`]),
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
	const [, label = '', value = ''] = match;
	const name = label.toLowerCase();
	if (WITHHELD_FIELD.test(name)) return [];
	// A parameter of a Content-* field cannot be an encoded word.
	if (!/[\x80-\xff]/.test(value) || name.startsWith('content-')) {
		return [{ name, value, line: `${label}:${value}` }];
	}
	const text = unfold(headerBytesToText(value)).trim();
	const encoded = ADDRESS_FIELD.test(name)
		? encodeAddressHeader(parseAddressObject(text).value.map(formatAddress))
		: encodeHeaderValue(text, label.length + 2);
	const line = Buffer.from(`${label}: ${encoded}`, 'utf8').toString('latin1');
	return [{ name, value, line }];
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
		const body = tree.bodies.get(node);
		const segment = tree.segments.get(node);
		// RFC 2046 allows neither a multipart nor an attached message to be encoded.
		if (!body || !segment || /^(?:multipart|message)\//.test(value)) return;
		const bytes = raw.subarray(body.start, body.end);
		if (isSevenBit(bytes)) return;
		const { cte, encoded } = encodePart(raw, tree, node, bytes);
		const header = raw
			.toString('latin1', segment.start, body.start)
			.replace(/^content-transfer-encoding[ \t]*:.*\r\n(?:[ \t].*\r\n)*/gim, '');
		chunks.push(
			raw.subarray(copied, segment.start),
			Buffer.from(`Content-Transfer-Encoding: ${cte}\r\n${header}${encoded}`, 'latin1')
		);
		copied = body.end;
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

function encodePart(raw: Buffer, tree: LocatedTree, node: MimeNode, bytes: Buffer) {
	const isEncoded = /^\s*(?:base64|quoted-printable)\s*$/i.test(
		node.headers.last('content-transfer-encoding') ?? ''
	);
	const text = isEncoded ? undefined : bytes.toString('utf8');
	if (text !== undefined && Buffer.from(text, 'utf8').equals(bytes)) {
		return { cte: 'quoted-printable', encoded: quotedPrintableEncode(text) };
	}
	// Another charset, or a body whose own encoding has over-long lines.
	const decoded = isEncoded ? decodePart(raw, tree, node) : bytes;
	const encoded = decoded.toString('base64').replace(/.{76}(?=.)/g, '$&\r\n');
	return { cte: 'base64', encoded };
}

function decodePart(raw: Buffer, tree: LocatedTree, leaf: MimeNode): Buffer {
	const body = tree.bodies.get(leaf);
	if (!body) return Buffer.alloc(0);
	const encoding = leaf.headers.last('content-transfer-encoding');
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
