/**
 * MTA Send provider adapter (module).
 *
 * Single-attempt `sendEmail` — the **Send dispatch (helper)**
 * owns the retry loop and uses `retryDelays` + `categorizeError`. The MTA's
 * `/send` endpoint accepts the body shape this module produces; failures
 * surface as `{ success: false, errorMessage, errorCode }` with the typed
 * code derived from the HTTP response.
 */

import { extractDomainOrNull } from '@owlat/shared/address';
import { correlationHeader } from '@owlat/shared/correlation';
import { isMtaSendErrorCode, type MtaSendRequestDraft } from '@owlat/mta-protocol/send';
import {
	EmailErrorCode,
	httpStatusToErrorCode,
	type DispatchExtrasInput,
	type EmailSendAttempt,
	type EmailSendParams,
	type MtaExtras,
	type MtaIpPool,
	type SendProviderModule,
	type SystemMailExtrasInput,
} from '../types';
import { clampRetryAfterMs, LOCAL_DEFER_MS, neverConnected } from '../errors';
import { decodeMtaRefusal, filesNotAcceptedYet, mtaConflictOf } from './refusal';
import { readMtaSendAnswer } from './answer';
import { custodyAfterRefusal } from './custody';
import { mtaIpPoolFor } from './ipPool';
export { resolveMtaRoutingDecision, type MtaRoutingDecisionResult } from './routingDecision';
import { bytesToBase64 } from '../../bytes';
import { sendProviderCatalogEntry } from '../catalog';
import { transportEnvOptional } from '../transportEnv';
import { sendTransportEnvName, type SendTransportRecord } from '../transports';

const MTA_TIMEOUT_MS = 30_000;
/** How often a message whose files the MTA cannot take yet is tried; the delivery deadline ends it. */
const FILES_RETRY_MS = 10 * 60_000;

export const mtaSendProvider: SendProviderModule<'mta'> = {
	kind: 'mta',
	retryDelays: sendProviderCatalogEntry('mta').retryDelays,

	/**
	 * The governed last mile's per-send extras.
	 *
	 * The owned MTA is the only transport that takes the full governance packet:
	 * the work identity it deduplicates on, the re-entry material its callback
	 * echoes back, and the authenticated lease it revalidates immediately before
	 * enqueue. Everything here is carried, never re-derived — the re-entry
	 * `retryState` in particular must stay byte-identical to the issued snapshot
	 * or the callback digest stops matching.
	 */
	buildDispatchExtras(input: DispatchExtrasInput): MtaExtras {
		return {
			messageId: input.idempotencyKey,
			workAttemptId: input.workAttemptId,
			routingReentryToken: input.routingReentryToken,
			routingReentry: input.routingReentry,
			organizationId: input.organizationId,
			messageType: input.messageType,
			deliveryDomain: input.deliveryDomain,
			routingLease: input.routingLease,
			// Carried from the decision request: the MTA refuses a lease that was
			// granted for another answer.
			allowWarmupOverflow: input.warmupOverflowEnabled === true,
			...(input.requireDkimSignature === true ? { requireDkimSignature: true } : {}),
			...(input.listUnsubscribeMailto === true ? { listUnsubscribeMailto: true } : {}),
			...(input.ipPool ? { ipPool: input.ipPool as MtaIpPool } : {}),
			...(input.correlationId ? { correlationId: input.correlationId } : {}),
			// Omitted, never zeroed, when the recipient has no score: the MTA reads
			// absence as "unknown" and applies its DEFAULT band, whereas 0 would
			// order the message behind every cold contact.
			...(input.engagementScore !== undefined ? { engagementScore: input.engagementScore } : {}),
		};
	},

	/**
	 * The SYSTEM/AUTH mail intake — password reset, invitation, double opt-in.
	 *
	 * Three constants and one fact. `intakePath: 'system'` and `organizationId:
	 * 'system'` are what make this a fixed-scope `/send/system` post rather than a
	 * governed campaign send, and `ipPool: 'transactional'` is the pool auth mail
	 * belongs in — none of them is a routing decision, which is exactly why they
	 * are the MTA's business and not the caller's. The fact is the
	 * idempotency key, the caller's or one minted per call. It travels as the
	 * MTA's `messageId`, because that is the id its intake dedups on
	 * (`deduplicatesOnIdempotencyKey: true` in the catalog is the same statement,
	 * read by the retry-disposition rule).
	 */
	buildSystemMailExtras(input: SystemMailExtrasInput): MtaExtras {
		return {
			ipPool: 'transactional',
			organizationId: 'system',
			intakePath: 'system',
			...(input.idempotencyKey ? { messageId: input.idempotencyKey } : {}),
			...(input.deliverBy !== undefined ? { deliverBy: input.deliverBy } : {}),
		};
	},

	async sendEmail(
		transport: SendTransportRecord,
		params: EmailSendParams,
		extras?: MtaExtras
	): Promise<EmailSendAttempt> {
		const baseUrl = transportEnvOptional(transport, 'MTA_API_URL');
		if (!baseUrl) {
			return {
				success: false,
				errorMessage: `${sendTransportEnvName('MTA_API_URL', transport.instanceKey)} environment variable is not set`,
				errorCode: EmailErrorCode.AUTH_FAILED,
			};
		}
		const apiKey = transportEnvOptional(transport, 'MTA_API_KEY');
		if (!apiKey) {
			return {
				success: false,
				errorMessage: `${sendTransportEnvName('MTA_API_KEY', transport.instanceKey)} environment variable is not set`,
				errorCode: EmailErrorCode.AUTH_FAILED,
			};
		}

		const fromDomain = extractDomainOrNull(params.from) ?? '';

		// The intake wire, typed against its one declaration. Every key here
		// is a field the MTA's handler reads off `MtaSendRequest`; `JSON.stringify`
		// drops the undefined ones exactly as it always has, so the bytes are
		// unchanged and a field renamed on either side no longer compiles on both.
		const body: MtaSendRequestDraft = {
			messageId: extras?.messageId ?? crypto.randomUUID(),
			workAttemptId: extras?.workAttemptId,
			routingReentryToken: extras?.routingReentryToken,
			routingReentry: extras?.routingReentry,
			to: params.to,
			from: params.from,
			subject: params.subject,
			html: params.html,
			text: params.text,
			replyTo: params.replyTo,
			headers: params.headers,
			ipPool: mtaIpPoolFor(extras?.ipPool, extras?.messageType),
			engagementScore: extras?.engagementScore,
			dkimDomain: extras?.dkimDomain ?? fromDomain,
			requireDkimSignature: extras?.requireDkimSignature,
			listUnsubscribeMailto: extras?.listUnsubscribeMailto,
			organizationId: extras?.organizationId,
			messageType: extras?.messageType,
			deliveryDomain: extras?.deliveryDomain,
			deliverBy: extras?.deliverBy,
			routingLease: extras?.routingLease,
			allowWarmupOverflow: extras?.allowWarmupOverflow,
			...(params.attachments?.length
				? {
						attachments: params.attachments.map((attachment) => ({
							filename: attachment.filename,
							contentType: attachment.contentType ?? 'application/octet-stream',
							contentBase64: bytesToBase64(attachment.content),
						})),
					}
				: {}),
		};

		const normalizedUrl = baseUrl.replace(/\/$/, '');
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), MTA_TIMEOUT_MS);

		try {
			const endpoint = extras?.intakePath === 'system' ? '/send/system' : '/send';
			const response = await fetch(`${normalizedUrl}${endpoint}`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
					...correlationHeader(extras?.correlationId, 'mta'),
				},
				body: JSON.stringify(body),
				signal: controller.signal,
			});

			if (!response.ok) {
				const errorText = await response.text().catch(() => 'Unknown error');
				if (body.attachments && filesNotAcceptedYet(errorText)) {
					return {
						success: false,
						errorMessage: errorText,
						errorCode: EmailErrorCode.FILES_NOT_ACCEPTED_YET,
						retryAfterMs: FILES_RETRY_MS,
					};
				}
				let retryAfterMs: number | undefined;
				let intakePending = false;
				if (response.status === 409) {
					// A non-JSON 409 decodes to an empty refusal; the categorizer still
					// handles it conservatively.
					const refusal = decodeMtaRefusal(errorText);
					// Narrowed through the package's accept-list, not compared against
					// a copy of one of its strings: drop `INTAKE_PENDING` from
					// `MTA_SEND_ERROR_CODES` and this comparison stops compiling
					// rather than silently never matching again.
					const code = isMtaSendErrorCode(refusal.code) ? refusal.code : undefined;
					intakePending = code === 'INTAKE_PENDING';
					if (refusal.retryAfterMs !== undefined) {
						retryAfterMs = clampRetryAfterMs(refusal.retryAfterMs, LOCAL_DEFER_MS);
					}
				}
				return {
					success: false,
					errorMessage: errorText,
					errorCode: intakePending
						? EmailErrorCode.SERVER_ERROR
						: this.categorizeError(errorText, response.status),
					...(retryAfterMs === undefined ? {} : { retryAfterMs }),
					...custodyAfterRefusal(response.status, intakePending),
				};
			}

			// Every body maps onto a branch explicitly (`./answer`): a JSON scalar is
			// a definite failure, `null` is acceptance-unknown, a non-JSON body
			// throws into the catch below.
			const answer = readMtaSendAnswer(await response.json());
			if (answer.kind === 'accepted') {
				return { success: true, id: answer.id };
			}
			if (answer.kind === 'unreadable') {
				return {
					success: false,
					errorMessage: answer.reason,
					errorCode: this.categorizeError(answer.reason),
					acceptanceUnknown: true,
				};
			}

			const errorText = answer.error ?? 'MTA returned unsuccessful response';
			return {
				success: false,
				errorMessage: errorText,
				errorCode: this.categorizeError(errorText, response.status),
			};
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			if (neverConnected(error)) {
				return {
					success: false,
					errorMessage,
					errorCode: EmailErrorCode.SERVER_ERROR,
					notAccepted: true,
				};
			}
			return {
				success: false,
				errorMessage,
				errorCode: this.categorizeError(errorMessage),
				acceptanceUnknown: true,
			};
		} finally {
			clearTimeout(timeout);
		}
	},

	/**
	 * Classify an MTA error response into a typed `EmailErrorCode`.
	 *
	 * MTA returns standard HTTP status codes plus a refusal body. A 409 that
	 * carries a decodable `code` (`./refusal`) is classified by that code alone,
	 * so rewording its prose cannot change the answer or its retry behaviour.
	 * Otherwise map by status code (cheapest, most reliable), then fall back to
	 * substring matching on the text for answers that carry no status or code
	 * (a thrown transport error, a 200 with `success: false`, a codeless 409).
	 */
	categorizeError(message: string, httpStatus?: number): EmailErrorCode {
		if (httpStatus === 409) {
			switch (mtaConflictOf(message)) {
				// The unreadable code is a narrower routing deferral whose origin must
				// not be folded into the receiver-governance bucket counted by gate 2.
				case 'lease_unreadable':
					return EmailErrorCode.ROUTING_LEASE_UNREADABLE;
				// The MTA revalidates the authoritative lease immediately before
				// enqueue. A breaker/IP-generation race must return to the worker so a
				// fresh decision is resolved; it is not a permanent content failure.
				case 'decision_deferred':
					return EmailErrorCode.ROUTING_DEFERRED;
				// The same reading `sendEmail` gives it: the MTA may still accept it.
				case 'intake_pending':
					return EmailErrorCode.SERVER_ERROR;
				// A coded refusal with no retry meaning (a missing lease, a code this
				// build does not know) is terminal.
				case 'refused':
					return EmailErrorCode.UNKNOWN;
				case undefined:
					break;
			}
		}
		if (httpStatus !== undefined) {
			const byStatus = httpStatusToErrorCode(httpStatus);
			if (byStatus !== undefined) return byStatus;
		}

		const lower = message.toLowerCase();

		if (lower.includes('abort') || lower.includes('timeout') || lower.includes('econnrefused')) {
			return EmailErrorCode.SERVER_ERROR;
		}
		if (lower.includes('rate') || lower.includes('too many')) {
			return EmailErrorCode.RATE_LIMIT;
		}
		if (
			lower.includes('invalid') &&
			(lower.includes('recipient') || lower.includes('to address'))
		) {
			return EmailErrorCode.INVALID_RECIPIENT;
		}
		if (
			lower.includes('dkim') ||
			(lower.includes('domain') && lower.includes('not')) ||
			lower.includes('sender') ||
			lower.includes('from address')
		) {
			return EmailErrorCode.INVALID_SENDER;
		}
		if (lower.includes('auth') || lower.includes('api key') || lower.includes('credential')) {
			return EmailErrorCode.AUTH_FAILED;
		}
		if (lower.includes('spam') || lower.includes('blocked') || lower.includes('rejected')) {
			return EmailErrorCode.CONTENT_REJECTED;
		}

		return EmailErrorCode.UNKNOWN;
	},
};
