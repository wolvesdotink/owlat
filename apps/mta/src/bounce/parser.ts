/**
 * Bounce DSN (Delivery Status Notification) parser
 *
 * Handles RFC 3464 DSN messages and non-standard bounce formats.
 * Extracts the original message ID and bounce classification.
 */

import type { ParsedMessage } from '@owlat/mail-message';
import type { BounceClassification } from '../types.js';
import { classifyBounce } from './classifier.js';
import { parseVerpAddress, isVerpSigningEnabled } from './verp.js';
import { addressText } from '../inbound/parsedAddress.js';
import type { ReportPart } from './reportParts.js';
import { logger } from '../monitoring/logger.js';

// Track unattributed bounce counts for monitoring
let unattributedBounceCount = 0;

/**
 * Get the count of unattributed bounces since process start (for metrics/monitoring)
 */
export function getUnattributedBounceCount(): number {
	return unattributedBounceCount;
}

/**
 * Pull the text of the RFC 3464 message/delivery-status MIME part out of a DSN's
 * recovered report parts. The authoritative Status:/Action:/Diagnostic-Code:
 * fields live in that machine-readable part — never in `parsed.text` — and it
 * routinely carries no Content-Disposition, so it is recovered from the MIME tree
 * ({@link ReportPart}) rather than `parsed.attachments`. Concatenates all
 * delivery-status parts found.
 */
function extractDeliveryStatusPart(reportParts: ReportPart[]): string | undefined {
	const parts: string[] = [];
	for (const part of reportParts) {
		if (part.contentType === 'message/delivery-status') {
			parts.push(part.content.toString('utf-8'));
		}
	}
	// A blank line, as between the recipients within one part.
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * What a delivery-status part says when the receiving side has given up. Blank
 * lines separate its recipients, and only the failed one's status counts.
 */
function finalFailureOf(deliveryStatus = ''): { status?: string } | undefined {
	const failed = deliveryStatus
		.split(/\r?\n[ \t]*\r?\n/)
		.find((recipient) => /^Action:[ \t]*failed\b/im.test(recipient));
	if (failed === undefined) return undefined;
	const status = /^Status:[ \t]*([45]\.\d{1,3}\.\d{1,3})\b/im.exec(failed)?.[1];
	return status ? { status } : {};
}

/**
 * Parse a bounce DSN message and extract classification details.
 *
 * `reportParts` are the message's recovered non-body MIME parts (the
 * `message/delivery-status` / `message/rfc822` parts mailparser used to surface
 * as `attachments`; see {@link extractReportParts}) — the delivery-status
 * classifier reads them.
 */
export function parseBounce(
	parsed: ParsedMessage,
	reportParts: ReportPart[],
	envelopeRcptTo?: string
): BounceClassification | null {
	// 1. Try to extract messageId from VERP envelope recipient
	let messageId: string | null = null;
	if (isVerpSigningEnabled() && envelopeRcptTo) {
		messageId = parseVerpAddress(envelopeRcptTo);
	}

	// Never attribute from an X-Owlat-Message-Id in the report: genuine DSNs echo
	// our outbound headers back, but a forged null-sender DSN can embed any value.
	// It would let a forged report suppress a healthy recipient and bypass the
	// VERP HMAC. The verified VERP token (step 1) is the only trusted source;
	// without it the bounce is unattributed.
	if (!messageId) {
		unattributedBounceCount++;

		// Log full details for debugging — these bounces are lost feedback
		// that could be hiding deliverability issues
		logger.warn(
			{
				subject: parsed.subject,
				from: addressText(parsed.from),
				envelopeRcptTo,
				hasAttachments: reportParts.length > 0,
				textPreview: parsed.text?.slice(0, 500),
				unattributedTotal: unattributedBounceCount,
			},
			'Unattributed bounce — could not extract message ID from DSN'
		);
		return null;
	}

	// 2. Classify the bounce. The organization is not read from the report:
	// `attachFeedbackProvenance` takes it from the record of the send.
	//
	// The authoritative RFC 3464 per-recipient fields (Status:/Action:/
	// Diagnostic-Code:) live in the machine-readable message/delivery-status
	// MIME part — not in `parsed.text`. A minimal standards DSN may carry the only
	// enhanced code there, so feed that part to the classifier (ahead of the
	// human-readable text) and let it parse the structured fields first.
	const deliveryStatus = extractDeliveryStatusPart(reportParts);
	const humanReadable = parsed.text ?? parsed.subject ?? '';
	const bodyText = deliveryStatus ? `${deliveryStatus}\n${humanReadable}` : humanReadable;
	const contentType = parsed.headers?.get('content-type');
	const classification = classifyBounce(
		bodyText,
		parsed.subject,
		typeof contentType === 'string' ? contentType : String(contentType ?? '')
	);

	const finalFailure = finalFailureOf(deliveryStatus);
	return {
		...classification,
		...(finalFailure ? { finalFailure } : {}),
		originalMessageId: messageId,
	};
}
