/**
 * The send intake's attachment boundary.
 *
 * `/send/system` carries a booking's `.ics` invite, a few KB from our own code,
 * and refuses anything else. `/send` carries the files of tenant mail: whoever
 * sent them named them, so an unusual name or type is replaced where it could
 * not go into a MIME header, and never costs the recipient the message. Their
 * bytes are checked and scanned by the backend, limited here to what one message
 * may weigh, and kept out of the job (`queue/contentStore.ts`).
 */

import type Redis from 'ioredis';
import {
	ATTACHMENTS_UNSUPPORTED_ERROR,
	MAX_SEND_CONTENT_BYTES,
	type MtaSendAttachment,
} from '@owlat/mta-protocol';
import { safeAttachmentFilename } from '@owlat/mail-message';
import { ACCEPTED_HOLD_MS, putContent } from '../queue/contentStore.js';
import type { MailClass } from '../queue/mailClass.js';
import type { EmailAttachment, EmailJob } from '../types.js';

const LIMITS = {
	system: { count: 4, bytes: 512 * 1024, label: '512 KiB' },
	governed: { count: 100, bytes: MAX_SEND_CONTENT_BYTES, label: '25 MiB' },
} as const;

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
/** `type/subtype` plus optional printable-ASCII parameters; no CR, LF or quote breaks out. */
const CONTENT_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?: *;[\x20-\x7e]*)?$/i;

/** 1-128 characters, none of them a control character, a quote, a slash or a backslash. */
function isSafeFilename(name: string): boolean {
	if (name.length < 1 || name.length > 128) return false;
	for (const char of name) {
		const code = char.charCodeAt(0);
		if (code < 0x20 || code === 0x7f || char === '"' || char === '/' || char === '\\') return false;
	}
	return true;
}

function isSafeContentType(type: string): boolean {
	return type.length <= 200 && CONTENT_TYPE_RE.test(type);
}

type AttachmentsReading =
	| { ok: true; attachments: EmailAttachment[] | undefined }
	| { ok: false; error: string };

/**
 * Read `attachments` off an unvalidated body. Absent or empty reads as none;
 * anything else must be a short list of well-formed entries.
 */
export function readSendAttachments(
	value: unknown,
	mode: 'governed' | 'postbox' | 'system'
): AttachmentsReading {
	if (value === undefined || (Array.isArray(value) && value.length === 0)) {
		return { ok: true, attachments: undefined };
	}
	if (mode === 'postbox') return { ok: false, error: ATTACHMENTS_UNSUPPORTED_ERROR };
	const limits = LIMITS[mode];
	if (!Array.isArray(value) || value.length > limits.count) {
		return {
			ok: false,
			error: `attachments must be an array of at most ${limits.count} entries`,
		};
	}
	let totalBytes = 0;
	const attachments: EmailAttachment[] = [];
	for (const entry of value as Partial<MtaSendAttachment>[]) {
		if (
			!entry ||
			typeof entry.filename !== 'string' ||
			typeof entry.contentType !== 'string' ||
			typeof entry.contentBase64 !== 'string' ||
			(mode === 'system' &&
				(!isSafeFilename(entry.filename) || !isSafeContentType(entry.contentType))) ||
			entry.contentBase64.length % 4 !== 0 ||
			!BASE64_RE.test(entry.contentBase64)
		) {
			return { ok: false, error: 'attachments contain a malformed entry' };
		}
		totalBytes += Buffer.byteLength(entry.contentBase64, 'base64');
		if (totalBytes > limits.bytes) {
			return { ok: false, error: `attachments exceed the ${limits.label} limit` };
		}
		attachments.push({
			filename: safeAttachmentFilename(entry.filename) || 'attachment',
			contentType: isSafeContentType(entry.contentType)
				? entry.contentType
				: 'application/octet-stream',
			contentBase64: entry.contentBase64,
		});
	}
	return { ok: true, attachments };
}

/** Keep the files out of the job: it names them, and `holder` is the job's own identity. */
export async function storeSendAttachments(
	redis: Redis,
	files: EmailAttachment[],
	holder: string,
	mailClass: MailClass
): Promise<NonNullable<EmailJob['storedAttachments']>> {
	return {
		contentId: await putContent(
			redis,
			Buffer.from(JSON.stringify(files)),
			[holder],
			ACCEPTED_HOLD_MS,
			mailClass
		),
		count: files.length,
		bytes: files.reduce((sum, f) => sum + Buffer.byteLength(f.contentBase64, 'base64'), 0),
	};
}

export const STORE_FULL_REFUSAL = {
	error: 'Too much mail is waiting for delivery — try again later',
	code: 'CONTENT_STORE_FULL',
} as const;
