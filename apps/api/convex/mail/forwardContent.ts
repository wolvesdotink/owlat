'use node';

/**
 * What an automatic forward carries: the text, HTML, pictures and files of a
 * delivered message, read from its row and its stored original.
 *
 * The forward is composed anew and the original is not attached or resent. It
 * leaves under the mailbox's own domain, so the original's From and signature
 * could not stay, and an attached original would carry past the sanitizer and
 * the malware scan exactly what they take out. What is left out is named in a
 * note at the top (`forwardNote.ts`).
 *
 * MEMORY. Only mail the MX took is forwarded, at most
 * `MAX_INBOUND_MESSAGE_BYTES`; it is read as bytes and each file decoded once,
 * for all targets together.
 */

import sanitizeHtml from 'sanitize-html';
import { htmlToPlainText, type ComposeAttachment } from '@owlat/mail-message';
import { decodeLocated, decodedLength, locateMimeTree } from '@owlat/mail-message/parse/locate';
import { bodyLeafKind, partFilename, type MimeNode } from '@owlat/mail-message/parse/body';
import { DEFAULT_CONTENT_MAX_SIZE_KB } from '@owlat/mta-protocol/contentScreening';
import { MAX_SEND_CONTENT_BYTES } from '@owlat/mta-protocol/send';
import { escapeHtml } from '@owlat/shared/html';
import { POSTBOX_SANITIZE_CONFIG } from '@owlat/shared/postboxSanitize';
import type { ActionCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { internal } from '../_generated/api';
import { getOptional } from '../lib/env';
import { safeDecodeURIComponent } from '../lib/inputGuards';
import { mapWithConcurrency } from '../lib/mapWithConcurrency';
import { logError } from '../lib/runtimeLog';
import { readSealedBlobBytesStreaming } from '../lib/sealedBlobStream';
import { forwardNote, type FileOmission, type ForwardOmission } from './forwardNote';
import { scanAttachmentBytes, type AttachmentScanVerdict, type MtaConfig } from './mtaClient';

/** The parts of a forward, ready to send. */
export interface ForwardContent {
	/** Sanitized. */
	html: string;
	text?: string;
	files: ComposeAttachment[];
	/** How many things the note names, for the log. */
	omitted: number;
}

/** One file of the original, decoded. */
interface OriginalFile {
	filename: string;
	contentType: string;
	contentId?: string;
	bytes: Uint8Array;
}

/** Most files one forward scans and carries. A crafted message can hold a thousand parts. */
const MAX_FORWARDED_FILES = 100;
const SCAN_CONCURRENCY = 4;
/** Unanswered scans after which the last try stops asking: each may take half a minute. */
const MAX_UNANSWERED_SCANS = 5;

/** Room for the headers, the note and the MIME framing. */
const FRAMING_BYTES = 256 * 1024;
/**
 * Longest HTML that goes into the message itself, with room for the note. The
 * MTA accepts a longer one and drops it later, when nobody is told.
 */
const MAX_BODY_HTML_BYTES = (DEFAULT_CONTENT_MAX_SIZE_KB - 32) * 1024;
/** Quoted-printable writes a byte as up to three, plus its line breaks. */
const TEXT_GROWTH = 3.25;
/** Base64 in lines of 76 characters. */
const encodedFileSize = (bytes: number) => Math.ceil(bytes / 57) * 78;

/**
 * Sanitize inbound HTML before re-emitting it through our outbound MTA.
 * The forwarded message ships out under the user's domain and may be
 * DKIM-signed by the MTA, which would launder the original sender's
 * phishing/XSS payload through the user's reputation. We re-run the
 * Postbox allowlist over the body to strip script tags, event handlers,
 * meta-refresh, base href, etc.
 */
export function forwardedHtml(body: { text?: string; html?: string }): string {
	const html = body.html ? sanitizeHtml(body.html, POSTBOX_SANITIZE_CONFIG) : '';
	// Never empty: the MTA refuses a message without HTML.
	return html.trim() ? html : `<pre>${escapeHtml(body.text ?? '')}</pre>`;
}

/** A Content-ID as both sides compare it: a `cid:` URL may be percent-encoded (RFC 2392). */
function normalizeCid(id: string): string {
	return (safeDecodeURIComponent(id) ?? id).toLowerCase();
}

/** The Content-IDs an HTML body shows, in `src` and in `url()`. */
function shownCids(html: string): Set<string> {
	return new Set(
		[...html.matchAll(/\bcid:([^"'\s<>)]+)/gi)].map((match) =>
			normalizeCid(match[1]!.replace(/&amp;/g, '&'))
		)
	);
}

const isAttachedMessage = (type: string) => type === 'message/rfc822' || type === 'message/global';

/** The part's own name, or one that opens with the right program. */
function nameOf(leaf: MimeNode): string {
	const name = partFilename(leaf);
	const { value, type, subtype } = leaf.contentType;
	if (isAttachedMessage(value)) {
		if (!name) return 'message.eml';
		return /\.eml$/i.test(name) ? name : `${name}.eml`;
	}
	if (name) return name;
	if (value === 'text/calendar') return 'invite.ics';
	return type === 'image' && /^[a-z0-9]{2,5}$/.test(subtype) ? `image.${subtype}` : 'attachment';
}

const TOKEN = /^[\w!#$&^.+-]+$/;
/** The parameters a file cannot be read without. */
const KEPT_PARAMS = ['charset', 'method', 'smime-type'];

function contentTypeOf(leaf: MimeNode): string {
	const { value, type, subtype, params } = leaf.contentType;
	// Files are sent as base64, which RFC 2046 §5.2.1 does not allow for message/*.
	if (type === 'message' || !TOKEN.test(type) || !TOKEN.test(subtype)) {
		return 'application/octet-stream';
	}
	const kept = KEPT_PARAMS.filter((name) => TOKEN.test(params[name] ?? ''));
	return [value, ...kept.map((name) => `${name}=${params[name]}`)].join('; ');
}

/**
 * Every part of the original that is not its text: also those without a name,
 * such as an invitation or a picture, which no attachment list has. Another
 * version of the body (`text/enriched` beside `text/html`) is not a file.
 */
function originalFiles(
	raw: Uint8Array,
	omit: (reason: FileOmission, filename: string) => void
): { files: OriginalFile[]; isIncomplete: boolean } {
	const { root, bodies, truncated } = locateMimeTree(raw);
	const files: OriginalFile[] = [];
	let isIncomplete = truncated;
	const visit = (node: MimeNode, parent?: MimeNode): void => {
		for (const child of node.children) visit(child, node);
		// Its boundary never comes: what it holds cannot be told apart.
		if (node.isMultipart && node.children.length === 0) isIncomplete = true;
		const body = bodies.get(node);
		if (!body || bodyLeafKind(node)) return;
		const isEmpty = !raw.subarray(body.start, body.end).some((byte) => byte > 0x20);
		const { value, type } = node.contentType;
		if (type === 'multipart') {
			// It names no boundary.
			if (!isEmpty) isIncomplete = true;
			return;
		}
		const isBodyVersion =
			parent?.contentType.value === 'multipart/alternative' &&
			type === 'text' &&
			value !== 'text/calendar' &&
			!partFilename(node);
		if (isBodyVersion) return;
		const filename = nameOf(node);
		if (files.length >= MAX_FORWARDED_FILES) return omit('count', filename);
		const encoding = node.headers.last('content-transfer-encoding');
		const size = decodedLength(raw, body, encoding);
		if (size === 0 && !isEmpty) return omit('unreadable', filename);
		files.push({
			filename,
			contentType: contentTypeOf(node),
			contentId: node.headers.last('content-id')?.replace(/[<>]/g, '').trim(),
			bytes: decodeLocated(raw, body, encoding, size),
		});
	};
	visit(root);
	return { files, isIncomplete };
}

/**
 * The files that may leave. Each is scanned here, because the scan on arrival
 * keeps no verdict per file and stops after a number of them.
 *
 * Where a scanner runs, a file without a verdict does not leave: nobody looks at
 * a forward before it goes. While tries remain, a scanner that does not answer
 * makes the forward wait. Without one, files go out unscanned, as in every other
 * send. The flag alone does not tell: it is on by default, also on an instance
 * that never started ClamAV, so the MTA says whether one has answered.
 */
async function filesAllowedOut(
	ctx: ActionCtx,
	mta: MtaConfig,
	files: OriginalFile[],
	isLastTry: boolean,
	omit: (reason: FileOmission, filename: string) => void
): Promise<OriginalFile[]> {
	const flags = await ctx.runQuery(internal.workspaces.featureFlags.getResolvedFlags, {});
	const isUnanswered = (verdict: AttachmentScanVerdict | undefined) =>
		flags['scan.files'] &&
		(!verdict || (verdict.kind === 'skipped' && verdict.hasScanner !== false));
	let unanswered = 0;
	const verdicts = await mapWithConcurrency(
		files,
		SCAN_CONCURRENCY,
		async (file) =>
			// The scanner refuses an empty body, and there is nothing in one.
			file.bytes.byteLength === 0
				? { kind: 'clean' as const }
				: scanAttachmentBytes(mta, file.filename, file.bytes, 'received'),
		{
			stopWhen: (verdict) =>
				isUnanswered(verdict) && ++unanswered >= (isLastTry ? MAX_UNANSWERED_SCANS : 1),
		}
	);
	if (unanswered > 0 && !isLastTry) throw new Error('the malware scanner did not answer');
	return files.filter((file, index) => {
		const verdict = verdicts[index];
		if (verdict?.kind === 'infected') omit('malware', file.filename);
		else if (verdict?.kind === 'refused') omit('program', file.filename);
		else if (isUnanswered(verdict)) omit('unscanned', file.filename);
		else return true;
		return false;
	});
}

/**
 * Read what a forward of `message` carries. Rejects when something may work a
 * moment later (storage or the scanner does not answer) and it is not the last
 * try; on the last one the forward goes out with a note instead.
 *
 * A message that arrived encrypted is forwarded with the text its row holds,
 * which was opened on arrival, and with its ciphertext as it came. Nothing is
 * decrypted for the forward.
 */
export async function loadForwardContent(
	ctx: ActionCtx,
	mta: MtaConfig,
	message: Doc<'mailMessages'>,
	args: { mailboxAddress: string; bodyText?: string; bodyHtml?: string },
	isLastTry: boolean
): Promise<ForwardContent> {
	const omissions: ForwardOmission[] = [];
	const omit = (reason: FileOmission, filename: string) => {
		omissions.push({ reason, filename });
	};
	const read = async (storageId: Id<'_storage'>): Promise<Uint8Array | null> => {
		const secret = getOptional('INSTANCE_SECRET');
		try {
			return await readSealedBlobBytesStreaming(ctx.storage, storageId, secret);
		} catch (err) {
			if (!isLastTry) throw err;
			logError('[Forward] a stored part of the message could not be read', err);
			return null;
		}
	};
	// A body over the inline limit is in storage only.
	const readText = async (storageId: Id<'_storage'> | undefined) => {
		const bytes = storageId ? await read(storageId) : null;
		return bytes ? new TextDecoder().decode(bytes) : undefined;
	};
	let text = args.bodyText ?? (await readText(message.textBodyStorageId));
	const sourceHtml = args.bodyHtml ?? (await readText(message.htmlBodyStorageId));
	if (!text && !sourceHtml && (message.textBodyStorageId || message.htmlBodyStorageId)) {
		omissions.push({ reason: 'text' });
	}
	let html = forwardedHtml({ text, html: sourceHtml });
	let longText: OriginalFile | undefined;
	if (Buffer.byteLength(html) > MAX_BODY_HTML_BYTES) {
		longText = sourceHtml
			? {
					filename: 'message.html',
					contentType: 'text/html; charset=utf-8',
					// Opened from disk, it has no header to name its charset.
					bytes: Buffer.from(`<!doctype html><meta charset="utf-8">${html}`),
				}
			: {
					filename: 'message.txt',
					contentType: 'text/plain; charset=utf-8',
					bytes: Buffer.from(text ?? ''),
				};
		html = '';
		text = '';
	}

	const raw = await read(message.rawStorageId);
	const original = raw && originalFiles(raw, omit);
	if (!original) {
		for (const { filename } of message.attachments) omit('unreadable', filename);
	}
	if (!original || original.isIncomplete) omissions.push({ reason: 'parts' });
	const found = original?.files ?? [];
	const allowed =
		found.length > 0 ? await filesAllowedOut(ctx, mta, found, isLastTry, omit) : found;

	const shown = shownCids(html);
	const textBytes = Buffer.byteLength(html) + Buffer.byteLength(text ?? html);
	let room = MAX_SEND_CONTENT_BYTES - FRAMING_BYTES - textBytes * TEXT_GROWTH;
	const files: ComposeAttachment[] = [];
	const add = ({ filename, contentType, contentId, bytes }: OriginalFile): boolean => {
		const size = encodedFileSize(bytes.byteLength);
		if (size > room) {
			omit('size', filename);
			return false;
		}
		room -= size;
		const isInline =
			!!contentId && contentType.startsWith('image/') && shown.has(normalizeCid(contentId));
		files.push({
			filename,
			contentType,
			isInline,
			...(isInline ? { contentId } : {}),
			data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
		});
		return true;
	};
	if (longText && add(longText)) {
		omissions.push({ reason: 'long', filename: longText.filename });
	}
	for (const file of allowed) add(file);
	const { inboundEncryptionInfo } = message;
	if (inboundEncryptionInfo?.isDecrypted && files.length > 0) {
		omissions.push({ reason: 'encrypted' });
	}

	if (omissions.length === 0) return { html, text, files, omitted: 0 };
	const locale = await ctx.runQuery(internal.mail.forwardFailure.ownerLocale, {
		mailboxId: message.mailboxId,
	});
	const note = forwardNote(omissions, args.mailboxAddress, locale);
	return {
		html: `${note.html}${html}`,
		text: [note.text, text || htmlToPlainText(html)].filter(Boolean).join('\n\n'),
		files,
		omitted: omissions.length,
	};
}
