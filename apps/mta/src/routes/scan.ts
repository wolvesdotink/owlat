/**
 * POST /scan/attachment — Scan an attachment for malware and dangerous file types
 * POST /scan/content    — Preview the content-screening verdict for a draft
 *
 * This endpoint combines:
 * 1. File type validation (magic bytes + extension check)
 * 2. ClamAV malware scanning (if ClamAV sidecar is available)
 *
 * Used by emailWorker.ts (Convex action) to validate attachments before sending.
 * The Convex runtime cannot run ClamAV directly, so it calls this MTA endpoint.
 *
 * Request:
 *   POST /scan/attachment
 *   Authorization: Bearer <MTA_API_KEY>
 *   Content-Type: application/octet-stream
 *   X-Filename: invoice.pdf   (percent-encoded and bounded to ~1 KiB by the
 *                              caller; see decodeFilenameHeader)
 *   X-File-Policy: received   (optional: a file out of received mail that is
 *                              forwarded. Refuses programs and scripts only,
 *                              where uploads must be on the type allowlist)
 *
 * Response:
 *   200: { clean: true }
 *   200: { clean: false, virus: "Eicar-Signature", reason: "Malware detected" }
 *   200: { clean: true, skipped: true, reason: "ClamAV unavailable", hasScanner }
 *        (`hasScanner: false` when none has answered here for a month)
 *   400: { error: "Missing X-Filename header" }
 *   401: { error: "Unauthorized" }
 *   413: { error: "Attachment too large" }
 */

import { Hono } from 'hono';
import type Redis from 'ioredis';
import { isRecord } from '@owlat/shared/utils/guards';
import {
	CONTENT_SCREENING_MAX_HTML_BYTES,
	CONTENT_SCREENING_MAX_SUBJECT_CHARS,
	type MtaContentScreeningRequest,
} from '@owlat/mta-protocol/contentScreening';
import type { MtaConfig } from '../config.js';
import {
	lazyClamClient,
	programFileReason,
	validateFileBytes,
} from '../intelligence/attachmentScan.js';
import { previewScreening } from '../intelligence/contentScreening.js';
import { MAX_ATTACHMENT_BYTES } from '@owlat/shared/attachments';
import { logger } from '../monitoring/logger.js';
import { masterKeyAuth } from '../auth/masterKeyAuth.js';
import { readJsonBody } from '../lib/jsonBody.js';
import { parserDecoder } from '@owlat/worker-protocol/decodeJson';

const MAX_ATTACHMENT_SIZE = MAX_ATTACHMENT_BYTES;

/**
 * Undo the client's percent-encoding of `X-Filename`.
 *
 * An HTTP header value is a ByteString, so a sender-chosen filename with a
 * Cyrillic or CJK character — or a CRLF — cannot be sent raw: the caller
 * (`apps/api/convex/mail/mtaClient.ts`) percent-encodes it, which leaves
 * ordinary ASCII names (and every extension the allowlist below judges)
 * byte-for-byte identical.
 *
 * Falls back to the raw value on a malformed sequence rather than refusing the
 * scan: a lone `%` in a filename is legal, and answering 400 for it would send
 * the caller down its fail-open path and leave the bytes unscanned — the exact
 * outcome the encoding exists to prevent.
 *
 * The caller also BOUNDS the value, because this server runs on Node's default
 * 16 KiB header limit and answers 431 above it — before this route is reached —
 * and a filename is sender-chosen and arrives unbounded. A truncated stem is
 * only ever a shorter log line here; the extension `validateFile` judges is the
 * part the caller keeps.
 */
function decodeFilenameHeader(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

/** Room for the JSON framing and escaping around the HTML body. */
const CONTENT_REQUEST_MAX_BYTES = CONTENT_SCREENING_MAX_HTML_BYTES * 2;

/** The longest address RFC 5321 allows in a path. */
const MAX_FROM_CHARS = 320;

/** Read a `/scan/content` body, or `null` when it is not one. */
function parseContentRequest(value: unknown): MtaContentScreeningRequest | null {
	if (!isRecord(value)) return null;
	const { from, subject, html } = value;
	if (typeof subject !== 'string' || subject.length > CONTENT_SCREENING_MAX_SUBJECT_CHARS) {
		return null;
	}
	if (typeof html !== 'string' || Buffer.byteLength(html) > CONTENT_SCREENING_MAX_HTML_BYTES) {
		return null;
	}
	if (from !== undefined && (typeof from !== 'string' || from.length > MAX_FROM_CHARS)) {
		return null;
	}
	// Header values: a CR or LF would let the caller write its own headers into
	// the message rspamd scores.
	if (/[\r\n]/.test(subject) || (from && /[\r\n]/.test(from))) return null;
	return { subject, html, ...(from ? { from } : {}) };
}

/**
 * Set while ClamAV answers scans, so that a stopped one differs from none at all.
 * One that still loads its first signatures counts as none until it answers.
 */
const SCANNER_SEEN_KEY = 'mta:scan:clamav-seen';
const SCANNER_SEEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export function createScanRoutes(config: MtaConfig, redis: Redis): Hono {
	const app = new Hono();

	// All scan routes require the master key (constant-time compare)
	app.use('*', masterKeyAuth(config));

	const getClamClient = lazyClamClient(config);

	// POST /scan/attachment
	app.post('/attachment', async (c) => {
		const filenameHeader = c.req.header('X-Filename');
		if (!filenameHeader) {
			return c.json({ error: 'Missing X-Filename header' }, 400);
		}
		const filename = decodeFilenameHeader(filenameHeader);

		// Read the binary body
		const body = await c.req.arrayBuffer();

		if (body.byteLength === 0) {
			return c.json({ error: 'Empty attachment body' }, 400);
		}

		if (body.byteLength > MAX_ATTACHMENT_SIZE) {
			return c.json(
				{
					error: `Attachment too large (${Math.round(body.byteLength / 1024 / 1024)}MB > ${Math.round(MAX_ATTACHMENT_SIZE / 1024 / 1024)}MB limit)`,
				},
				413
			);
		}

		const buffer = Buffer.from(body);

		// Step 1: File type validation (fast, pure TS)
		const fileValidation = validateFileBytes(filename, buffer);
		const refusal =
			c.req.header('X-File-Policy') === 'received'
				? programFileReason(filename, buffer)
				: fileValidation.allowed
					? null
					: (fileValidation.reason ?? 'File type not accepted');

		if (refusal !== null) {
			logger.warn(
				{ filename, reason: refusal, detectedType: fileValidation.detectedType },
				'Attachment blocked by file type validation'
			);

			return c.json({
				clean: false,
				reason: refusal,
				detectedType: fileValidation.detectedType,
				stage: 'file_type_validation',
			});
		}

		// Step 2: ClamAV malware scan
		const clam = getClamClient();
		const scanResult = await clam.scan(buffer);

		if (scanResult.skipped) {
			logger.warn({ filename, error: scanResult.error }, 'ClamAV scan skipped — failing open');

			return c.json({
				clean: true,
				skipped: true,
				reason: scanResult.error ?? 'ClamAV unavailable',
				// Not known counts as yes: the caller then waits, and asks again.
				hasScanner: await redis.exists(SCANNER_SEEN_KEY).then(
					(count) => count > 0,
					() => true
				),
			});
		}
		await redis.set(SCANNER_SEEN_KEY, '1', 'EX', SCANNER_SEEN_TTL_SECONDS).catch((err: unknown) => {
			logger.warn({ err }, 'Could not record that ClamAV answered');
		});

		if (!scanResult.clean) {
			logger.warn({ filename, virus: scanResult.virus }, 'Malware detected in attachment');

			return c.json({
				clean: false,
				virus: scanResult.virus,
				reason: `Malware detected: ${scanResult.virus}`,
				stage: 'clamav',
			});
		}

		return c.json({ clean: true });
	});

	// POST /scan/content — how content screening would judge this draft. Queues
	// nothing and records nothing; the campaign pre-send check calls it.
	app.post('/content', async (c) => {
		const read = await readJsonBody(
			c,
			parserDecoder(parseContentRequest, '$: not a content screening request'),
			{ maxBytes: CONTENT_REQUEST_MAX_BYTES, tooLargeMessage: 'Content too large' }
		);
		if (!read.ok) return read.response;
		return c.json(await previewScreening(redis, read.value, config));
	});

	// GET /scan/health — Check ClamAV status
	app.get('/health', async (c) => {
		const clam = getClamClient();
		const status = clam.getStatus();
		const pingOk = await clam.ping();

		return c.json({
			clamav: {
				healthy: status.healthy,
				pingOk,
				activeScanCount: status.activeScanCount,
				pendingCount: status.pendingCount,
			},
		});
	});

	return app;
}
