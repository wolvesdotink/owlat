/**
 * Resend Send provider adapter (module).
 *
 * Single-attempt `sendEmail` via the Resend SDK; failures are
 * classified by the response's `error.name` / `error.statusCode` first, then
 * fall back to substring matching.
 */

import { Resend } from 'resend';
import { withTimeout } from '../../inputGuards';
import {
	EmailErrorCode,
	httpStatusToErrorCode,
	parseRetryAfterDeltaMs,
	type DispatchExtrasInput,
	type EmailSendAttempt,
	type EmailSendParams,
	type ResendExtras,
	type SendProviderModule,
	type SystemMailExtrasInput,
} from '../types';
import {
	isDefiniteHttpRefusal,
	isOpenServerError,
	requestFailureOf,
	unansweredAttempt,
	namesUnverifiedSender,
} from '../errors';
import { sendProviderCatalogEntry } from '../catalog';
import { bytesToBase64 } from '../../bytes';
import { refuseNonAsciiMailbox, relayAddresses } from '../mailboxAddresses';
import { transportEnvRequired } from '../transportEnv';
import type { SendTransportRecord } from '../transports';
const RESEND_TIMEOUT_MS = 30_000;
const RESEND_TIMEOUT_MESSAGE = 'Resend API call timed out';

// One client per CONFIGURED TRANSPORT, not one per deployment: two `resend`
// transports carry different API keys, so caching by kind would leak the first
// instance's credential into the second one's sends.
const cachedClients = new Map<string, Resend>();

function getResendClient(transport: SendTransportRecord): Resend {
	const cached = cachedClients.get(transport.id);
	if (cached) return cached;
	const client = new Resend(transportEnvRequired(transport, 'RESEND_API_KEY'));
	cachedClients.set(transport.id, client);
	return client;
}

export const resendSendProvider: SendProviderModule<'resend'> = {
	kind: 'resend',
	retryDelays: sendProviderCatalogEntry('resend').retryDelays,

	/**
	 * Resend's one per-send knob: the stable idempotency key, forwarded as the
	 * `Idempotency-Key` header so a surviving retry de-dupes AT RESEND instead of
	 * double-sending. The governed boundary derives the key from the durable Send
	 * row, which is what makes it stable across attempts.
	 */
	buildDispatchExtras(input: DispatchExtrasInput): ResendExtras {
		return { idempotencyKey: input.idempotencyKey };
	},

	/**
	 * The same knob on the system/auth mail path, where the key is the
	 * caller's or one minted per call. Forwarding it is what makes this kind's
	 * catalog `deduplicatesOnIdempotencyKey: true` true in practice: without the
	 * header, a repeat after an ambiguous timeout is simply a second mail.
	 */
	buildSystemMailExtras(input: SystemMailExtrasInput): ResendExtras | undefined {
		return input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : undefined;
	},

	async sendEmail(
		transport: SendTransportRecord,
		params: EmailSendParams,
		extras?: ResendExtras
	): Promise<EmailSendAttempt> {
		let client: Resend;
		try {
			client = getResendClient(transport);
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			return {
				success: false,
				errorMessage,
				errorCode: EmailErrorCode.AUTH_FAILED,
			};
		}

		const refused = refuseNonAsciiMailbox('Resend', params);
		if (refused) return refused;
		const { from, to, replyTo } = relayAddresses(params);

		try {
			const result = await withTimeout(
				client.emails.send(
					{
						to,
						from,
						subject: params.subject,
						html: params.html,
						// The author's plain-text version (or a strip of the UNTRACKED
						// html). Without it Resend derives its own text part from the
						// tracked html, redirect links included.
						text: params.text,
						replyTo,
						headers:
							params.headers && Object.keys(params.headers).length > 0 ? params.headers : undefined,
						attachments: params.attachments?.map((a) => ({
							filename: a.filename,
							content: bytesToBase64(a.content),
							// `contentType`, not `content_type`: the SDK's own
							// `parseAttachments` reads this key and emits the snake_case
							// wire field itself. Passing the wire spelling made it an
							// excess property that was dropped, leaving Resend to guess the
							// type from the filename.
							contentType: a.contentType,
						})),
					},
					// Stable idempotency key → Resend `Idempotency-Key` header, so a
					// surviving retry of the same Send de-dupes at Resend.
					extras?.idempotencyKey ? { idempotencyKey: extras.idempotencyKey } : undefined
				),
				RESEND_TIMEOUT_MS,
				RESEND_TIMEOUT_MESSAGE
			);

			if (result.error) {
				const errorName = result.error.name ?? '';
				const errorMessage = result.error.message ?? 'Resend send failed';
				const status = result.error.statusCode ?? undefined;
				// Only a 5xx is read by status: Resend uses 403 for an unverified
				// sender as well as for a bad key, and its `name` tells them apart.
				const errorCode = this.categorizeError(
					`${errorName}: ${errorMessage}`,
					status !== undefined && status >= 500 ? status : undefined
				);
				// A server error with no status is the SDK's own fetch failing, for a
				// reason it does not pass on.
				const isUnanswered = status === undefined && errorCode === EmailErrorCode.SERVER_ERROR;
				const isOpen =
					isUnanswered ||
					isOpenServerError(errorCode, status) ||
					// The first request under this key is still running.
					errorName === 'concurrent_idempotent_requests';
				const retryAfterMs = parseRetryAfterDeltaMs(result.headers?.['retry-after'] ?? null);
				return {
					success: false,
					errorMessage,
					errorCode: isOpen ? EmailErrorCode.AMBIGUOUS_TIMEOUT : errorCode,
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					...(isDefiniteHttpRefusal(errorCode, status) ? { notAccepted: true as const } : {}),
				};
			}

			return { success: true, id: result.data?.id ?? '' };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			return unansweredAttempt(
				requestFailureOf(error),
				errorMessage,
				this.categorizeError(errorMessage)
			);
		}
	},

	/**
	 * Classify a Resend error. Resend errors carry a `name` (e.g.
	 * `rate_limit_exceeded`, `invalid_to_field`, `missing_api_key`) plus a
	 * `message`. The dispatch helper passes `${error.name}: ${error.message}`.
	 */
	categorizeError(message: string, httpStatus?: number): EmailErrorCode {
		if (httpStatus !== undefined) {
			const byStatus = httpStatusToErrorCode(httpStatus);
			if (byStatus !== undefined) return byStatus;
		}

		const lower = message.toLowerCase();

		if (
			lower.includes('rate_limit') ||
			lower.includes('rate limit') ||
			lower.includes('too many') ||
			// `daily_quota_exceeded` / `monthly_quota_exceeded`
			lower.includes('quota_exceeded')
		) {
			return EmailErrorCode.RATE_LIMIT;
		}
		if (
			lower.includes('internal_server_error') ||
			lower.includes('application_error') ||
			lower.includes('timeout') ||
			lower.includes('timed out') ||
			lower.includes('econnrefused')
		) {
			return EmailErrorCode.SERVER_ERROR;
		}
		if (
			lower.includes('invalid_to_field') ||
			lower.includes('invalid_to') ||
			(lower.includes('invalid') && (lower.includes('recipient') || lower.includes('to ')))
		) {
			return EmailErrorCode.INVALID_RECIPIENT;
		}
		if (
			lower.includes('invalid_from_field') ||
			lower.includes('invalid_from') ||
			lower.includes('not_verified') ||
			lower.includes('domain_not_verified') ||
			namesUnverifiedSender(message) ||
			(lower.includes('invalid') && (lower.includes('from') || lower.includes('sender')))
		) {
			return EmailErrorCode.INVALID_SENDER;
		}
		if (
			lower.includes('missing_api_key') ||
			lower.includes('invalid_api_key') ||
			lower.includes('restricted_api_key') ||
			lower.includes('unauthorized')
		) {
			return EmailErrorCode.AUTH_FAILED;
		}
		if (
			lower.includes('validation_error') &&
			(lower.includes('spam') || lower.includes('blocked'))
		) {
			return EmailErrorCode.CONTENT_REJECTED;
		}
		if (lower.includes('spam') || lower.includes('blocked')) {
			return EmailErrorCode.CONTENT_REJECTED;
		}

		return EmailErrorCode.UNKNOWN;
	},
};

// Exported for tests that need to bypass the lazy-init cache between cases.
export function _resetResendClientCacheForTests(): void {
	cachedClients.clear();
}
