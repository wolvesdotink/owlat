/**
 * POST /send/content — store one finished message for the recipients of a
 * Postbox send, and the claim `/send/postbox` makes on it per recipient.
 *
 * Uploading once keeps a message with attachments out of every recipient's
 * request and out of every queued job (see `queue/contentStore.ts`).
 */

import type { Context } from 'hono';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import { MAX_SEND_CONTENT_BYTES, type MtaSendContentAccepted } from '@owlat/mta-protocol';
import type { AuthContext } from '../server.js';
import type { EmailJob } from '../types.js';
import { checkSystemHealth } from '../scaling/degradation.js';
import { isIntakeFull } from '../queue/intakeLimit.js';
import { logger } from '../monitoring/logger.js';
import { readJsonBody } from '../lib/jsonBody.js';
import { validatorDecoder } from '@owlat/worker-protocol/decodeJson';
import {
	acceptContentHolder,
	ContentStoreFullError,
	isContentId,
	putContent,
	readContentPrefix,
	UPLOAD_HOLD_MS,
} from '../queue/contentStore.js';
import {
	AUTHORED_HEADER_ERRORS,
	isSameMailbox,
	MAX_AUTHORED_HEADER_BYTES,
	readAuthoredHeader,
} from '../smtp/authoredMessage.js';
import { SEND_BODY_MAX_BYTES, sendContentBodyValidator } from './sendBody.js';
import { isAcceptedIntake } from './sendReceipt.js';

const MESSAGE_ID_RE = /^[\x21-\x7e]{1,200}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const TOO_LARGE = `The message is too large: the limit is ${MAX_SEND_CONTENT_BYTES / 1024 / 1024} MiB`;

export function createSendContentHandler(queue: Queue<EmailJob>, redis: Redis) {
	return async (c: Context) => {
		const health = await checkSystemHealth(redis);
		if (!health.redisHealthy) return c.json({ error: 'Service temporarily unavailable' }, 503);
		if (!(c.get('auth') as AuthContext).isMasterKey) {
			return c.json({ error: 'Content intake requires the master credential' }, 403);
		}

		const read = await readJsonBody(c, validatorDecoder(sendContentBodyValidator), {
			maxBytes: SEND_BODY_MAX_BYTES,
			tooLargeMessage: TOO_LARGE,
		});
		if (!read.ok) return read.response;
		const { messageIds, mimeBase64 } = read.value;
		if (messageIds.length === 0 || !messageIds.every((id) => MESSAGE_ID_RE.test(id))) {
			return c.json({ error: 'messageIds must name the posts that use this content' }, 400);
		}
		// A message with an accepted recipient still needs its upload: without it the
		// producer cannot repeat the post that tells it so.
		if (await isIntakeFull(queue, 'personal')) {
			const repeats = await Promise.all(
				messageIds.map((id) => isAcceptedIntake(queue, redis, id, id))
			);
			if (!repeats.includes(true)) {
				return c.json({ error: 'Queue backpressure — try again later' }, 429);
			}
		}
		if (mimeBase64.length % 4 !== 0 || !BASE64_RE.test(mimeBase64)) {
			return c.json({ error: 'mimeBase64 must be valid base64' }, 400);
		}
		const bytes = Buffer.from(mimeBase64, 'base64');
		if (bytes.length > MAX_SEND_CONTENT_BYTES) return c.json({ error: TOO_LARGE }, 413);
		const header = readAuthoredHeader(bytes);
		if (!header.ok) return c.json({ error: AUTHORED_HEADER_ERRORS[header.error] }, 400);

		try {
			const contentId = await putContent(redis, bytes, messageIds, UPLOAD_HOLD_MS, 'personal');
			return c.json({ success: true, contentId } satisfies MtaSendContentAccepted);
		} catch (err) {
			const isFull = err instanceof ContentStoreFullError;
			logger.error({ err, bytes: bytes.length }, 'Message content not stored');
			return c.json(
				{
					error: isFull
						? 'Too much mail is waiting for delivery — try again later'
						: 'Failed to store the message',
				},
				503
			);
		}
	};
}

type ContentClaim = { ok: true } | { ok: false; error: string; status: 400 | 403 | 409 };

/**
 * Bind a stored message to one recipient's job. The From the recipient will see
 * is the stored one, so it has to be the address the intake just authorized for
 * the mailbox: this is the forgery hard stop for finished messages.
 */
export async function claimAuthoredContent(
	redis: Redis,
	contentId: string,
	messageId: string,
	authorizedFrom: string
): Promise<ContentClaim> {
	if (!isContentId(contentId)) return { ok: false, error: 'Invalid contentId', status: 400 };
	const prefix = await readContentPrefix(redis, contentId, MAX_AUTHORED_HEADER_BYTES);
	if (prefix) {
		const header = readAuthoredHeader(prefix);
		if (!header.ok || !isSameMailbox(header.fromAddress, authorizedFrom)) {
			return { ok: false, error: 'The message From does not match this mailbox', status: 403 };
		}
		if (await acceptContentHolder(redis, contentId, messageId)) return { ok: true };
	}
	return { ok: false, error: 'The message content is no longer stored', status: 409 };
}
