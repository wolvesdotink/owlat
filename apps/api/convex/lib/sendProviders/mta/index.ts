/**
 * MTA Send provider adapter (module).
 *
 * Single-attempt `sendEmail` — the **Send dispatch (helper)**
 * owns the retry loop and uses `retryDelays` + `categorizeError`. The MTA's
 * `/send` endpoint accepts the body shape this module produces; failures
 * surface as `{ success: false, errorMessage, errorCode }` with the typed
 * code derived from the HTTP response.
 */

import { extractDomainOrNull, isRecord, ROUTING_LEASE_TOKEN_MAX_LENGTH } from '@owlat/shared';
import { correlationHeader } from '@owlat/shared/correlation';
import {
	MTA_RELAY_ALLOWED_REASON,
	isMtaRelayDecisionReason,
	mtaDeferReasonOrigin,
	type MtaRoutingDecision,
	type MtaRoutingDecisionRequest,
} from '@owlat/mta-protocol/routingDecision';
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
import { clampRetryAfterMs, LOCAL_DEFER_MS } from '../errors';
import { decodeMtaRefusal, filesNotAcceptedYet, mtaConflictOf } from './refusal';
import { readMtaSendAnswer } from './answer';
import { mtaIpPoolFor } from './ipPool';
import { bytesToBase64 } from '../../bytes';
import { sendProviderCatalogEntry } from '../catalog';
import { transportEnvOptional } from '../transportEnv';
import { sendTransportEnvName, type SendTransportRecord } from '../transports';

const MTA_TIMEOUT_MS = 30_000;
/** How often a message whose files the MTA cannot take yet is tried; the delivery deadline ends it. */
const FILES_RETRY_MS = 10 * 60_000;
const MTA_DECISION_TIMEOUT_MS = 5_000;

/** The fetch causes that mean no connection was made, so nothing of the request left this host. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'UND_ERR_CONNECT_TIMEOUT',
]);

function neverConnected(error: unknown): boolean {
	const cause = error instanceof Error ? error.cause : undefined;
	return isRecord(cause) && NEVER_CONNECTED_CODES.has(cause['code']);
}

/**
 * A decision, plus whether a `defer` means the endpoint could not be reached
 * at all: a refused connection, a timeout, or a 5xx from the MTA or the proxy
 * in front of it. That is an outage the caller waits out (a hold bounded by
 * the delivery deadline), not an answer. A 4xx, a malformed body and an
 * unconfigured endpoint stay ordinary deferrals: they do not clear by waiting,
 * so the routing attempt cap ends them.
 */
export type MtaRoutingDecisionResult =
	| Exclude<MtaRoutingDecision, { kind: 'defer' }>
	| (Extract<MtaRoutingDecision, { kind: 'defer' }> & { isUnreachable?: true });

const UNREACHABLE_DEFER: MtaRoutingDecisionResult = {
	kind: 'defer',
	retryAfterMs: LOCAL_DEFER_MS,
	origin: 'local',
	isUnreachable: true,
};

/**
 * Take a last-mile routing lease from ONE configured MTA transport.
 *
 * `transport` names WHICH one, for the same reason `sendEmail` takes it: a
 * lease is granted by the MTA that will be asked to honour it, so taking it
 * from the default instance and then presenting it to `mta#secondary` would be
 * presenting one server's decision to another. The caller passes the transport
 * it is about to send through.
 *
 * `input` IS the request body, typed against its one declaration rather
 * than restated field by field: the MTA's `validRequest` checks an EXACT key
 * list, so a field added to `MtaRoutingDecisionRequest` and honoured there while
 * this producer still emitted the old body would be answered 400 — and a 400 is
 * indistinguishable here from an unreachable endpoint, so every governed
 * own-MTA send would defer with nothing failing to compile. The one divergence
 * is `ipPool`: the wire requires it, this caller may omit it, and
 * {@link mtaIpPoolFor} fills it in from the message type.
 */
export async function resolveMtaRoutingDecision(
	transport: SendTransportRecord,
	input: Omit<MtaRoutingDecisionRequest, 'ipPool'> & { ipPool?: MtaExtras['ipPool'] },
	correlationId?: string
): Promise<MtaRoutingDecisionResult> {
	const baseUrl = transportEnvOptional(transport, 'MTA_API_URL');
	const apiKey = transportEnvOptional(transport, 'MTA_API_KEY');
	if (!baseUrl || !apiKey) return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), MTA_DECISION_TIMEOUT_MS);
	try {
		const response = await fetch(`${baseUrl.replace(/\/$/, '')}/send/decision`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${apiKey}`,
				// A header, never a body key: the decision intake checks an exact key list.
				...correlationHeader(correlationId, 'mta'),
			},
			body: JSON.stringify({ ...input, ipPool: mtaIpPoolFor(input.ipPool, input.messageType) }),
			signal: controller.signal,
		});
		if (response.status >= 500) return UNREACHABLE_DEFER;
		if (!response.ok) return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
		let value: unknown;
		try {
			value = await response.json();
		} catch (error) {
			// A body that is not JSON is an answer we cannot read, not an outage. A
			// body cut off by a reset or by the timeout above is the outage.
			if (error instanceof SyntaxError) {
				return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
			}
			return UNREACHABLE_DEFER;
		}
		if (typeof value !== 'object' || value === null || Array.isArray(value)) {
			return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
		}
		const result = value as Record<string, unknown>;
		if (result['decision'] === 'mta') {
			const lease = result['lease'];
			if (
				Object.keys(result).length === 2 &&
				typeof lease === 'object' &&
				lease !== null &&
				!Array.isArray(lease) &&
				Object.keys(lease).length === 3 &&
				typeof (lease as Record<string, unknown>)['token'] === 'string' &&
				((lease as Record<string, unknown>)['token'] as string).length > 0 &&
				((lease as Record<string, unknown>)['token'] as string).length <=
					ROUTING_LEASE_TOKEN_MAX_LENGTH &&
				typeof (lease as Record<string, unknown>)['providerProbe'] === 'boolean' &&
				typeof (lease as Record<string, unknown>)['globalProbe'] === 'boolean'
			) {
				return {
					kind: 'mta',
					leaseToken: (lease as Record<string, string>)['token']!,
					isProviderProbe: (lease as Record<string, boolean>)['providerProbe']!,
					isGlobalProbe: (lease as Record<string, boolean>)['globalProbe']!,
				};
			}
		}
		// The accept-list is the package's constant, never a mirror of it: a relay
		// reason the emitter may legally send but this reader does not recognise
		// falls through to the unrecognised-answer return below and becomes a
		// 60-second defer that `delivery/deferralOutcome.ts` never counts — a
		// failover silently turned into a wait. The defer half is derived the same
		// way, one line down.
		if (
			result['decision'] === 'relay' &&
			Object.keys(result).length === 2 &&
			isMtaRelayDecisionReason(result['reason'])
		) {
			return { kind: 'relay', reason: result['reason'] };
		}
		if (
			result['decision'] === 'relay' &&
			Object.keys(result).length === 1 &&
			input.candidateProvider === 'relay'
		) {
			return { kind: 'relay', reason: MTA_RELAY_ALLOWED_REASON };
		}
		const deferOrigin = mtaDeferReasonOrigin(result['reason']);
		if (
			result['decision'] === 'defer' &&
			Object.keys(result).length === 3 &&
			Object.keys(result).every((key) => ['decision', 'reason', 'retryAfterMs'].includes(key)) &&
			deferOrigin !== undefined
		) {
			const retryAfterMs = result['retryAfterMs'];
			// AN ANSWER THE MTA ITSELF GAVE, which is not the same as an answer ABOUT
			// THIS IDENTITY: the reason decides that, and only its `governed` half is
			// the defer shape gate 2 may count. Honour the delay either way — the
			// message waits the same amount of time whoever is at fault.
			return {
				kind: 'defer',
				origin: deferOrigin,
				retryAfterMs: clampRetryAfterMs(
					typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
					LOCAL_DEFER_MS
				),
			};
		}
		// THE UNRECOGNISED ANSWER, deliberately beside the malformed-body and
		// timeout cases: a body we cannot fully validate is a body we did not
		// understand, and an answer we did not understand is not an observation
		// about this identity. A NEW DEFER REASON ON THE MTA SIDE THEREFORE LANDS
		// HERE AND STOPS BEING COUNTED until it is added to
		// `MTA_DEFER_REASON_ORIGIN` with an origin beside it — the two sides change
		// together, which is the safe direction (a reason nobody vouched for cannot
		// halt a cell) but never a silent one.
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	} catch {
		// The request never got an answer: refused, reset, or aborted by the
		// timeout above.
		return UNREACHABLE_DEFER;
	} finally {
		clearTimeout(timeout);
	}
}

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
			// Only a campaign may spend warm-up overflow: transactional mail is not
			// what a warming schedule is pacing, so the route's permission alone
			// never grants it.
			allowWarmupOverflow: Boolean(input.messageType === 'campaign' && input.warmupOverflowEnabled),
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
	 * are the MTA's business and not the caller's. The fact is the caller's
	 * idempotency key, carried as the MTA's `messageId` because that is the id its
	 * intake dedups on (`deduplicatesOnIdempotencyKey: true` in the catalog is the
	 * same statement, read by the retry-disposition rule). Absent ⇒ omitted, and
	 * the MTA mints a random one.
	 *
	 * Lifted verbatim out of `maintenance/systemMail.ts`'s `if (provider === 'mta')` arm, so
	 * the /send/system body is byte-for-byte what it has always been.
	 */
	buildSystemMailExtras(input: SystemMailExtrasInput): MtaExtras {
		return {
			ipPool: 'transactional',
			organizationId: 'system',
			intakePath: 'system',
			...(input.idempotencyKey ? { messageId: input.idempotencyKey } : {}),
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
				// The intake answers 429 and 503 before it queues anything. Any other
				// 5xx can follow a queued job (a lost Redis reply, a gateway that gave
				// up), and the MTA deduplicates the replay.
				const isRefused = response.status === 429 || response.status === 503;
				const isOpen = intakePending || (response.status >= 500 && !isRefused);
				return {
					success: false,
					errorMessage: errorText,
					errorCode: intakePending
						? EmailErrorCode.SERVER_ERROR
						: this.categorizeError(errorText, response.status),
					...(retryAfterMs === undefined ? {} : { retryAfterMs }),
					...(isRefused ? { notAccepted: true as const } : {}),
					...(isOpen ? { acceptanceUnknown: true as const } : {}),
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
