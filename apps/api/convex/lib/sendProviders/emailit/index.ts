'use node';

/** Emailit transport adapter. Authentication and provider tracking stay at this boundary. */
import { isRecord } from '@owlat/shared/utils/guards';
import { withTimeout } from '../../inputGuards';
import { redactSecret } from '../../redactSecret';
import {
	EmailErrorCode,
	httpStatusToErrorCode,
	parseRetryAfterDeltaMs,
	type DispatchExtrasInput,
	type EmailitExtras,
	type EmailSendAttempt,
	type EmailSendParams,
	type SendProviderModule,
} from '../types';
import { isAmbiguousPostDispatchTimeout, isDefiniteHttpRefusal } from '../errors';
import { sendProviderCatalogEntry } from '../catalog';
import { transportEnvRequired } from '../transportEnv';
import type { SendTransportRecord } from '../transports';
import { bytesToBase64 } from '../../bytes';

export const EMAILIT_SEND_URL = 'https://api.emailit.com/v2/emails';
const EMAILIT_SEND_TIMEOUT_MS = 30_000;
const EMAILIT_TIMEOUT_MESSAGE = 'Emailit API call timed out';

function safeErrorMessage(body: string, status: number, apiKey: string): string {
	let message = `Emailit send failed (HTTP ${status})`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		// Gateway HTML and malformed payloads are intentionally not surfaced.
	}
	// Only Emailit's own `{ message }` / `{ error }` text is surfaced.
	if (isRecord(parsed)) {
		const text = parsed['message'];
		const error = parsed['error'];
		if (typeof text === 'string' && text.trim()) message = text;
		else if (typeof error === 'string' && error.trim()) message = error;
	}
	return redactSecret(message, apiKey);
}

function responseId(value: unknown): string | null {
	if (!value || typeof value !== 'object') return null;
	const id = (value as { id?: unknown }).id;
	return typeof id === 'string' && id.trim().length > 0 ? id : null;
}

export const emailitSendProvider: SendProviderModule<'emailit'> = {
	kind: 'emailit',
	retryDelays: sendProviderCatalogEntry('emailit').retryDelays,

	buildDispatchExtras(input: DispatchExtrasInput): EmailitExtras {
		return { idempotencyKey: input.idempotencyKey };
	},

	// No buildSystemMailExtras: the catalog declares
	// `deduplicatesOnIdempotencyKey: false` (vendor dedup unproven), and the
	// declaration-wiring parity test refuses a key the disposition cannot
	// trust. Restore the builder together with the flag once proven.

	async sendEmail(
		transport: SendTransportRecord,
		params: EmailSendParams,
		extras?: EmailitExtras
	): Promise<EmailSendAttempt> {
		let apiKey: string;
		try {
			apiKey = transportEnvRequired(transport, 'EMAILIT_API_KEY');
		} catch (error) {
			return {
				success: false,
				errorMessage: error instanceof Error ? error.message : 'Emailit is not configured',
				errorCode: EmailErrorCode.AUTH_FAILED,
			};
		}

		const abort = new AbortController();
		try {
			const response = await withTimeout(
				fetch(EMAILIT_SEND_URL, {
					method: 'POST',
					headers: {
						Authorization: `Bearer ${apiKey}`,
						'Content-Type': 'application/json',
						...(extras?.idempotencyKey ? { 'Idempotency-Key': extras.idempotencyKey } : {}),
					},
					body: JSON.stringify({
						from: params.from,
						to: params.to,
						subject: params.subject,
						html: params.html,
						...(params.text !== undefined ? { text: params.text } : {}),
						...(params.replyTo ? { reply_to: params.replyTo } : {}),
						...(params.headers && Object.keys(params.headers).length > 0
							? { headers: params.headers }
							: {}),
						...(params.attachments
							? {
									attachments: params.attachments.map((attachment) => ({
										filename: attachment.filename,
										content: bytesToBase64(attachment.content),
										content_type: attachment.contentType ?? 'application/octet-stream',
										encoding: 'base64',
									})),
								}
							: {}),
						// Owlat owns open/click instrumentation across every transport.
						tracking: { loads: false, clicks: false },
					}),
					signal: abort.signal,
				}),
				EMAILIT_SEND_TIMEOUT_MS,
				EMAILIT_TIMEOUT_MESSAGE
			);

			if (!response.ok) {
				const body = await response.text().catch(() => '');
				const retryAfterMs = parseRetryAfterDeltaMs(response.headers.get('Retry-After'));
				const errorCode = this.categorizeError(body, response.status);
				return {
					success: false,
					errorMessage: safeErrorMessage(body, response.status, apiKey),
					errorCode,
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					...(isDefiniteHttpRefusal(errorCode, response.status)
						? { notAccepted: true as const }
						: {}),
				};
			}

			const id = responseId(await response.json());
			return id
				? { success: true, id }
				: {
						success: false,
						errorMessage: 'Emailit returned no message id',
						errorCode: EmailErrorCode.UNKNOWN,
					};
		} catch (error) {
			const message = redactSecret(
				error instanceof Error ? error.message : 'Unknown error',
				apiKey
			);
			const name = error instanceof Error ? error.name : undefined;
			// A timeout after the request left may sit on top of an accepted
			// message. Report the fact; `sendProviderDispatch` reads the catalog
			// (no proven dedup, `unknown-on-timeout`) and returns it terminal with
			// `acceptanceUnknown` instead of re-sending it blind.
			if (isAmbiguousPostDispatchTimeout(name, message, EMAILIT_TIMEOUT_MESSAGE)) {
				return {
					success: false,
					errorMessage: message,
					errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
				};
			}
			return { success: false, errorMessage: message, errorCode: this.categorizeError(message) };
		} finally {
			abort.abort();
		}
	},

	categorizeError(message: string, httpStatus?: number): EmailErrorCode {
		if (httpStatus !== undefined) {
			const code = httpStatusToErrorCode(httpStatus);
			if (code !== undefined) return code;
		}
		const lower = message.toLowerCase();
		if (lower.includes('rate limit') || lower.includes('too many'))
			return EmailErrorCode.RATE_LIMIT;
		if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('econn')) {
			return EmailErrorCode.SERVER_ERROR;
		}
		if (lower.includes('api key') || lower.includes('unauthorized'))
			return EmailErrorCode.AUTH_FAILED;
		if (lower.includes('sender') || lower.includes('from address'))
			return EmailErrorCode.INVALID_SENDER;
		if (lower.includes('recipient') || lower.includes('to address')) {
			return EmailErrorCode.INVALID_RECIPIENT;
		}
		if (lower.includes('spam') || lower.includes('content')) return EmailErrorCode.CONTENT_REJECTED;
		return EmailErrorCode.UNKNOWN;
	},
};
