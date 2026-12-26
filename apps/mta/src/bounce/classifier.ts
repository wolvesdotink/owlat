/**
 * Bounce classification engine
 *
 * Classifies bounce messages into hard/soft/complaint categories
 * using RFC 3464 DSN codes and heuristic pattern matching.
 */

import type { BounceClassification, FinalFailure } from '../types.js';
// Hard/soft free-text patterns are shared with the Resend webhook adapter so the
// two can't drift. The DSN-code precedence + complaint detection below stay local.
import { classifyBounceMessage } from '@owlat/shared/bounceClassification';
import { readSmtpReply, reportedRefusalCause, type SmtpReply } from '@owlat/shared/bounceCause';

// Complaint patterns — spam report
const COMPLAINT_PATTERNS =
	/feedback-report|feedback-type:\s*abuse|spam complaint|complaint about message/i;

/**
 * Classify a bounce/DSN message
 *
 * Order of precedence:
 * 1. Check for ARF complaint indicators
 * 2. Parse the structured RFC 3464 per-recipient fields (Status:/Action:/
 *    Diagnostic-Code:) — the authoritative machine-readable codes that live in
 *    the message/delivery-status MIME part (RFC 3464 §2.3)
 * 3. Fall back to a loose enhanced-status-code scan over the whole body
 * 4. Pattern match against known hard/soft bounce messages
 * 5. Default to soft bounce (safer — doesn't auto-blocklist)
 */
export function classifyBounce(
	bodyText: string,
	subject?: string,
	contentType?: string
): BounceClassification {
	const combined = `${bodyText} ${subject ?? ''} ${contentType ?? ''}`;

	// 1. Check for ARF/complaint
	if (COMPLAINT_PATTERNS.test(combined)) {
		return {
			type: 'complained',
			bounceType: 'hard',
			message: truncate(bodyText),
		};
	}

	// 2. Parse the structured RFC 3464 per-recipient fields first. These are the
	// authoritative codes (in the message/delivery-status part); a standards DSN
	// may carry the only enhanced code here and leave the human-readable text
	// without one, so this must take precedence over the loose free-text scan.
	const structured = parseStructuredDsn(bodyText);
	const report = withoutReturnedMessage(bodyText);
	const byFields = classifyByFields(structured, bodyText, report);
	if (byFields) return byFields;

	// 3. Fall back to a loose enhanced-status-code scan over the whole body. With
	// no fields to read, a report that quotes no reply is judged by its own words.
	const reportedReply = quotedReply(report) ?? { text: report };
	const enhancedCode = structured.status ?? extractEnhancedCode(bodyText);
	if (enhancedCode) {
		const classification = classifyByEnhancedCode(
			enhancedCode,
			bodyText,
			structured.action,
			reportedReply
		);
		if (classification) return classification;
	}

	// 4. Free-text pattern matching (shared with the Resend adapter), then
	// 5. default to soft (safer) — both handled by classifyBounceMessage.
	return {
		type: 'bounced',
		bounceType: classifyBounceMessage(combined),
		...senderCause(undefined, reportedReply),
		message: truncate(bodyText),
		diagnosticCode: enhancedCode ?? structured.diagnosticCode,
	};
}

/**
 * Classify by the machine-readable fields of one recipient, or null when they
 * decide nothing.
 */
function classifyByFields(
	structured: StructuredDsn,
	bodyText: string,
	report: string
): BounceClassification | null {
	if (structured.status) {
		const classification = classifyByEnhancedCode(
			structured.status,
			bodyText,
			structured.action,
			structured.remoteReply
		);
		if (classification) return classification;
	}
	// An explicit `Action: failed` with no enhanced status code is still a
	// permanent failure per RFC 3464 §2.3.3.
	if (structured.action !== 'failed') return null;
	return {
		type: 'bounced',
		bounceType: 'hard',
		...senderCause(undefined, structured.remoteReply ?? quotedReply(report)),
		message: truncate(bodyText),
		diagnosticCode: structured.diagnosticCode,
	};
}

/**
 * What a delivery-status part says when the receiving side has given up, or
 * undefined. Blank lines separate its recipients, and only the failed one is
 * read: the others, the prose and our own subject say nothing about it.
 */
export function classifyFinalFailure(deliveryStatus: string): FinalFailure | undefined {
	const failed = deliveryStatus
		.split(/\r?\n[ \t]*\r?\n/)
		.find((recipient) => /^Action:[ \t]*failed\b/im.test(recipient));
	if (failed === undefined) return undefined;
	const structured = parseStructuredDsn(failed);
	const classification = classifyByFields(structured, failed, failed);
	if (!classification) return undefined;
	const { bounceType, bounceCause } = classification;
	return {
		bounceType,
		...(bounceCause ? { bounceCause } : {}),
		// A failed recipient with a 2.x.x code contradicts itself; the code is not passed on.
		...(structured.status && !structured.status.startsWith('2')
			? { status: structured.status }
			: {}),
	};
}

/**
 * Structured RFC 3464 per-recipient fields parsed out of the
 * message/delivery-status MIME part (RFC 3464 §2.3).
 */
interface StructuredDsn {
	/** Enhanced status code from the `Status:` field, e.g. "5.1.1". */
	status?: string;
	/** Normalized `Action:` field value, e.g. "failed", "delayed". */
	action?: string;
	/** Raw `Diagnostic-Code:` field value, if present. */
	diagnosticCode?: string;
	/**
	 * The remote server's reply, which an `smtp`-typed `Diagnostic-Code` holds
	 * verbatim (RFC 3464 §2.3.6).
	 */
	remoteReply?: SmtpReply;
}

/**
 * Parse the authoritative RFC 3464 per-recipient fields. These are
 * field-name-anchored (`Status:`, `Action:`, `Diagnostic-Code:`) so they only
 * match the machine-readable DSN part, not arbitrary numbers in prose.
 */
function parseStructuredDsn(text: string): StructuredDsn {
	const statusMatch = text.match(/^[ \t]*Status:[ \t]*([245]\.\d{1,3}\.\d{1,3})\b/im);
	const actionMatch = text.match(/^[ \t]*Action:[ \t]*([A-Za-z-]+)/im);
	const diagMatch = text.match(/^[ \t]*Diagnostic-Code:[ \t]*(.+)$/im);
	return {
		status: statusMatch?.[1],
		action: actionMatch?.[1]?.toLowerCase(),
		diagnosticCode: diagMatch?.[1]?.trim(),
		remoteReply: smtpDiagnosticReply(text),
	};
}

/**
 * The SMTP reply in the Diagnostic-Code. The field may be folded onto
 * continuation lines, so those are joined first.
 */
function smtpDiagnosticReply(text: string): SmtpReply | undefined {
	const field = text.match(/^[ \t]*Diagnostic-Code:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/im)?.[1];
	return readSmtpReply(field?.replace(/\r?\n[ \t]+/g, ' '));
}

/**
 * Where a report starts quoting our own message: a separator line, or the first
 * header of the copy. Our subject and body say nothing about the refusal.
 */
const RETURNED_MESSAGE_START =
	/^--.*\b(?:copy|original|message (?:headers?|body|text|follows))\b|^(?:Received|Return-Path|DKIM-Signature|Message-ID|MIME-Version):/im;

/**
 * The reply a report without the RFC 3464 fields quotes in its text, as qmail
 * (`Remote host said: 554-...`), Exim (on lines of its own, or after `host
 * mx.example.com [192.0.2.1]:`) and sendmail (`<<< 554 ...`) do. It runs to the
 * next blank line.
 */
function quotedReply(report: string): SmtpReply | undefined {
	const quoted = report.match(
		/(?:^[ \t]*(?:<<<[ \t]*)?|\bsaid:[ \t]*|\]:[ \t]*)([45]\d\d[ -][ \t]*\S.*(?:\r?\n[ \t]*\S.*)*)/m
	)?.[1];
	return readSmtpReply(quoted);
}

/** The report's own text, without the copy of our message it may end with. */
function withoutReturnedMessage(bodyText: string): string {
	const start = bodyText.search(RETURNED_MESSAGE_START);
	return start === -1 ? bodyText : bodyText.slice(0, start);
}

/**
 * The `bounceCause` field for a DSN that refuses our sending identity, else
 * nothing. `status` is the report's own code.
 */
function senderCause(
	status: string | undefined,
	remoteReply: SmtpReply | undefined
): { bounceCause?: 'sender' } {
	return reportedRefusalCause(status, remoteReply) === 'sender' ? { bounceCause: 'sender' } : {};
}

/**
 * Extract RFC 3464 enhanced status code from bounce message
 * e.g., "5.1.1", "4.2.2"
 */
function extractEnhancedCode(text: string): string | undefined {
	const match = text.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/);
	return match?.[1];
}

/**
 * Classify based on RFC 3464 enhanced status codes
 * See https://www.iana.org/assignments/smtp-enhanced-status-codes/
 *
 * The enhanced-code class is the primary driver. The `action` argument (from the
 * RFC 3464 `Action:` field, when present) is informational here: a `4.x` code is
 * temporary regardless, and a `5.x` code is permanent regardless, so the code
 * itself already encodes the disposition. `action` is only used as a tiebreaker
 * by the caller when no `Status:` code is present.
 */
function classifyByEnhancedCode(
	code: string,
	bodyText: string,
	_action?: string,
	remoteReply?: SmtpReply
): BounceClassification | null {
	const [classDigit] = code.split('.').map(Number);
	// X.7.x (security/policy) and the X.1.x codes about the sender's own address
	// refuse our sending identity, not the recipient. The disposition below is
	// unchanged; the cause tells Convex not to blocklist or count the address.
	const cause = senderCause(code, remoteReply);

	// Class 5 = permanent failure, except 5.2.2 mailbox full (soft despite 5xx).
	if (classDigit === 5) {
		const bounceType = code === '5.2.2' ? 'soft' : 'hard';
		return {
			type: 'bounced',
			bounceType,
			...cause,
			message: truncate(bodyText),
			diagnosticCode: code,
		};
	}

	// Class 4 = temporary failure
	if (classDigit === 4) {
		return {
			type: 'bounced',
			bounceType: 'soft',
			...cause,
			message: truncate(bodyText),
			diagnosticCode: code,
		};
	}

	return null;
}

function truncate(text: string, maxLen = 500): string {
	return text.length > maxLen ? text.slice(0, maxLen) + '...' : text;
}
