/** Typed outcomes and retry policy shared by send-provider adapters. */

import { isRecord } from '@owlat/shared/utils/guards';
import type { ProviderSuppression } from '../../webhooks/types';

export enum EmailErrorCode {
	/** Rate limit exceeded — retryable */
	RATE_LIMIT = 'RATE_LIMIT',
	/**
	 * The provider paused or suspended the account's sending. Retryable, because
	 * nothing is wrong with the message, but only a person can end it.
	 */
	ACCOUNT_PAUSED = 'ACCOUNT_PAUSED',
	/** Temporary server error — retryable */
	SERVER_ERROR = 'SERVER_ERROR',
	/** Invalid recipient — not retryable */
	INVALID_RECIPIENT = 'INVALID_RECIPIENT',
	/** Invalid sender domain — not retryable */
	INVALID_SENDER = 'INVALID_SENDER',
	/** Authentication failed — not retryable */
	AUTH_FAILED = 'AUTH_FAILED',
	/** Content rejected (spam, etc.) — not retryable */
	CONTENT_REJECTED = 'CONTENT_REJECTED',
	/**
	 * It is open whether the provider already accepted (and delivered) the
	 * message: the request timed out or its connection broke after it left, or
	 * the answer does not settle it (a bare 500, a 502, a 200 we cannot read).
	 * Relay adapters only REPORT this fact (see {@link requestFailureOf} and
	 * {@link isOpenServerError}) and never report such an outcome under a
	 * retryable code. `sendProviderDispatch` decides what it means from the
	 * catalog. It retries only a kind that deduplicates on an idempotency key AND
	 * only when the extras carry one; otherwise the result is terminal, and a kind
	 * declaring `acceptanceSemantics: 'unknown-on-timeout'` gets
	 * `acceptanceUnknown: true` stamped on it so the governed boundary can park
	 * the Send.
	 */
	AMBIGUOUS_TIMEOUT = 'AMBIGUOUS_TIMEOUT',
	/**
	 * The envelope carries a non-ASCII (RFC 6531 SMTPUTF8 / EAI) mailbox but the
	 * destination server did not advertise `SMTPUTF8`. There is no ASCII downgrade
	 * for a UTF-8 local-part, so the client fails closed rather than mangling the
	 * address — a permanent, NOT-retryable condition distinct from a generic
	 * server error.
	 */
	SMTPUTF8_UNSUPPORTED = 'SMTPUTF8_UNSUPPORTED',
	/** A last-mile safety lease changed; reschedule with a fresh decision. */
	ROUTING_DEFERRED = 'ROUTING_DEFERRED',
	/**
	 * The MTA could not READ the routing lease it had granted — a truncated or
	 * corrupt record in its own store, not a lease that aged out or stopped
	 * binding. Reschedules exactly like `ROUTING_DEFERRED`; it is a separate code
	 * because it is a separate CLAIM. `ROUTING_DEFERRED` says the MTA declined
	 * this sending identity, and gate 2 halts a cell at 25% of those; this one
	 * says our own storage failed with no receiver involved, so
	 * `delivery/governedDispatch.ts` marks its deferral `local` and the gate does
	 * not count it. The wire code is
	 * `ROUTING_LEASE_UNREADABLE_CODE` in `@owlat/shared`.
	 */
	ROUTING_LEASE_UNREADABLE = 'ROUTING_LEASE_UNREADABLE',
	/**
	 * The MTA cannot take this message's files yet: its message store is full, or
	 * an update has not replaced it. Nothing was queued and nobody refused the
	 * message, so it is tried again until the delivery deadline and spends no attempt.
	 */
	FILES_NOT_ACCEPTED_YET = 'FILES_NOT_ACCEPTED_YET',
	/** Unknown error */
	UNKNOWN = 'UNKNOWN',
}

export type EmailSendAttempt =
	| { success: true; id: string }
	| {
			success: false;
			errorMessage: string;
			errorCode: EmailErrorCode;
			retryAfterMs?: number;
			/**
			 * The transport may hold the message: no answer was observed, or one that
			 * does not settle it (an MTA 500, a gateway error, a pending intake).
			 */
			acceptanceUnknown?: true;
			/**
			 * PROOF that the relay did not take the message: it answered and declined
			 * (a 429, a 503, an SMTP 4xx), or the SMTP transaction ended before DATA.
			 * Only a refusal carrying this may be sent again after a long wait, so an
			 * adapter that cannot tell leaves it out, and the send fails instead of
			 * risking a second copy. The owned MTA reports what it cannot prove as
			 * `acceptanceUnknown` instead: its intake deduplicates the replay.
			 */
			notAccepted?: true;
			/**
			 * The recipient consequence the provider attached to a refusal in its
			 * own send response (a Mandrill `rejected` result off its reject list),
			 * minted by the adapter from the same table its webhook uses. The
			 * governed dispatch records it before it fails the send.
			 */
			suppression?: ProviderSuppression;
	  };

/**
 * Map a transport-level HTTP status to a typed `EmailErrorCode`, or
 * `undefined` when the status carries no definitive classification (the
 * caller then falls back to provider-specific message parsing).
 *
 * Shared status → code prelude across the MTA/SES/Resend `categorizeError`
 * methods: `429 → RATE_LIMIT`, `5xx → SERVER_ERROR`, `401/403 → AUTH_FAILED`.
 * Only providers that surface an HTTP status (the MTA today) reach the
 * 401/403 branch; SES/Resend never pass a status, so this only folds the
 * shared prelude and leaves each provider's own error parsing intact.
 */
export function httpStatusToErrorCode(status: number): EmailErrorCode | undefined {
	if (status === 429) return EmailErrorCode.RATE_LIMIT;
	if (status >= 500) return EmailErrorCode.SERVER_ERROR;
	if (status === 401 || status === 403) return EmailErrorCode.AUTH_FAILED;
	return undefined;
}

/**
 * Does this HTTP answer prove the provider did not take the message (see
 * `notAccepted`)? A 429 or 503 does, and so does a throttle or quota error a
 * provider reports under a 400 (SES) or a 500 (Mandrill). A bare 500 does not:
 * the provider may have queued the message before it broke. Neither do 502, 504
 * and the CDN codes above them, which a gateway writes without knowing what the
 * provider did.
 */
export function isDefiniteHttpRefusal(code: EmailErrorCode, status: number | undefined): boolean {
	if (status === undefined || status < 400) return false;
	if (isAccountLimitCode(code)) return status <= 500 || status === 503;
	return code === EmailErrorCode.SERVER_ERROR && status === 503;
}

/**
 * Does this 5xx answer leave open whether the provider took the message? The
 * counterpart of {@link isDefiniteHttpRefusal}: every 5xx that is not proof of
 * a refusal is doubt.
 */
export function isOpenServerError(code: EmailErrorCode, status: number | undefined): boolean {
	return status !== undefined && status >= 500 && !isDefiniteHttpRefusal(code, status);
}

/**
 * Does the code say that the account may not send right now, while the provider
 * itself works? Such an answer is no failure of the provider.
 */
export function isAccountLimitCode(code: EmailErrorCode): boolean {
	return code === EmailErrorCode.RATE_LIMIT || code === EmailErrorCode.ACCOUNT_PAUSED;
}

/**
 * Retry predicate over the typed error code. The dispatch helper retries on
 * the account limits and on `SERVER_ERROR`; everything else is terminal.
 */
export function isRetryableErrorCode(code: EmailErrorCode): boolean {
	return isAccountLimitCode(code) || code === EmailErrorCode.SERVER_ERROR;
}

/** Lower bound on any provider- or MTA-supplied retry delay. */
export const RETRY_AFTER_MIN_MS = 1_000;
/** Upper bound on any provider- or MTA-supplied retry delay. */
export const RETRY_AFTER_MAX_MS = 3_600_000;
/**
 * The wait for a deferral WE decided locally (a missing MTA configuration, an
 * unreadable decision answer, a lease we could not mint) rather than one a
 * receiver or the MTA asked for.
 */
export const LOCAL_DEFER_MS = 60_000;
/**
 * The wait after a used-up sending quota or a paused account when the provider
 * names none. Both last for hours, so a shorter wait only spends workers on
 * refusals.
 */
export const QUOTA_RETRY_AFTER_MS = RETRY_AFTER_MAX_MS;

/**
 * Does the text of a `RATE_LIMIT` refusal name a used-up quota rather than a
 * rate? Providers share one code for both, and only the words tell them apart.
 */
export function namesUsedUpQuota(errorMessage: string): boolean {
	return /quota|\bcredits exceeded\b|\bdaily\b.*\blimit\b/i.test(errorMessage);
}

/**
 * Does a refusal say that sending is paused for the account? Amazon SES answers
 * so under the code of a refused message, by API (`MessageRejected`) and by SMTP
 * (554). It has to name the sending: an account that is merely "suspended" can
 * be the recipient's.
 */
export function namesPausedAccount(errorMessage: string): boolean {
	return /\bsending (?:is )?(?:paused|suspended) for (?:this|your) account\b/i.test(errorMessage);
}

/**
 * Does a refusal say that the From address or its domain is not set up at the
 * provider? Providers answer that under the codes of a bad message or a bad key.
 */
export function namesUnverifiedSender(errorMessage: string): boolean {
	const unverifiedSender =
		/\b(?:sender|from|domain|identity|identities|email address)\b.*\bnot (?:yet |been )?(?:verified|authori[sz]ed|allowed|permitted|owned)\b|\bnot match a verified sender\b/i;
	return unverifiedSender.test(errorMessage);
}

/**
 * Bound a retry delay to `[RETRY_AFTER_MIN_MS, RETRY_AFTER_MAX_MS]`. The one
 * clamp every site that turns a remote answer into a schedule goes through.
 * An absent or non-finite value takes `fallbackMs`, which is clamped as well.
 */
export function clampRetryAfterMs(ms: number | undefined, fallbackMs: number): number {
	const value = ms !== undefined && Number.isFinite(ms) ? ms : fallbackMs;
	return Math.min(Math.max(value, RETRY_AFTER_MIN_MS), RETRY_AFTER_MAX_MS);
}

/** Parse a bounded RFC 9110 Retry-After delta-seconds value. */
export function parseRetryAfterDeltaMs(headerValue: string | null): number | undefined {
	if (headerValue === null) return undefined;
	const seconds = Number(headerValue.trim());
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	// `seconds` is finite and positive, so the only non-finite product is an
	// overflow: an absurdly long wait, which the upper bound already answers.
	return clampRetryAfterMs(Math.round(seconds * 1_000), RETRY_AFTER_MAX_MS);
}

/** Codes of a request that failed before a connection existed. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'UND_ERR_CONNECT_TIMEOUT',
]);

/** The system calls that run before a connection exists, so their failure proves there was none. */
const CONNECTING_SYSCALLS: ReadonlySet<unknown> = new Set(['connect', 'getaddrinfo']);

/** Node's text for a TLS handshake the peer cut off. Its code is ECONNRESET, like a reset mid-request. */
const TLS_SETUP_CUT_OFF =
	'Client network socket disconnected before secure TLS connection was established';

/** Certificate refusals. The TLS handshake ends on our side, before any of the request is written. */
const UNTRUSTED_CERTIFICATE_CODES: ReadonlySet<unknown> = new Set([
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'CERT_UNTRUSTED',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'ERR_TLS_CERT_ALTNAME_INVALID',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** `fetch` wraps the network error as `cause`; the Node HTTP client throws it bare. */
function networkErrorOf(error: unknown): Record<string, unknown> | undefined {
	const cause = isRecord(error) ? error['cause'] : undefined;
	if (isRecord(cause)) return cause;
	return isRecord(error) ? error : undefined;
}

/** Did this request fail before a usable connection existed, so that nothing of it left this host? */
export function neverConnected(error: unknown): boolean {
	const failure = networkErrorOf(error);
	if (failure === undefined) return false;
	// One entry per address that was tried.
	const tried = failure['errors'];
	if (Array.isArray(tried) && tried.length > 0) return tried.every(neverConnected);
	return (
		NEVER_CONNECTED_CODES.has(failure['code']) ||
		CONNECTING_SYSCALLS.has(failure['syscall']) ||
		failure['message'] === TLS_SETUP_CUT_OFF
	);
}

/**
 * What a request that ended without an answer proves about the message.
 *
 *  - `never_connected`: nothing left this host, so it may be sent again.
 *  - `not_sendable`: nothing left this host either, and waiting does not help: an
 *    untrusted certificate, or a request `fetch` could not build (it throws a
 *    `TypeError` that names no cause; its network failures always name one).
 *  - `open`: everything else. The provider may hold the message.
 */
export type RequestFailure = 'never_connected' | 'not_sendable' | 'open';

export function requestFailureOf(error: unknown): RequestFailure {
	if (neverConnected(error)) return 'never_connected';
	const isUnbuildable = error instanceof TypeError && error.cause === undefined;
	return isUnbuildable || UNTRUSTED_CERTIFICATE_CODES.has(networkErrorOf(error)?.['code'])
		? 'not_sendable'
		: 'open';
}

/**
 * The attempt an adapter reports for a request that ended without an answer.
 * `notSendableCode` is the adapter's own reading of the `not_sendable` error.
 */
export function unansweredAttempt(
	failure: RequestFailure,
	errorMessage: string,
	notSendableCode: EmailErrorCode
): EmailSendAttempt {
	switch (failure) {
		case 'never_connected':
			return {
				success: false,
				errorMessage,
				errorCode: EmailErrorCode.SERVER_ERROR,
				notAccepted: true,
			};
		case 'not_sendable':
			return { success: false, errorMessage, errorCode: notSendableCode };
		case 'open':
			return { success: false, errorMessage, errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT };
	}
}
