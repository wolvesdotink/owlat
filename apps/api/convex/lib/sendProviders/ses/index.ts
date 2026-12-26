'use node';

/**
 * SES Send provider adapter (module).
 *
 * Single-attempt `sendEmail` via the AWS SDK; failures are
 * classified by the SDK error's `name` first, then fall back to substring
 * matching for cases where the SDK throws untyped errors.
 *
 * Every send composes its own MIME with `@owlat/mail-message` (through the
 * shared `toComposeInput`, exactly as the SMTP and Mandrill adapters do) and
 * goes out through `SendRawEmailCommand`. One path carries the plain-text
 * part, the custom headers (List-Unsubscribe / List-Unsubscribe-Post for RFC
 * 8058 one-click unsubscribe, which `SendEmailCommand` would drop), the
 * attachments, a Message-ID and a Date. Header sanitising belongs to the
 * composer.
 *
 * `'use node'`: the composer returns a Node `Buffer`. The only production
 * importer is the `'use node'` `providers/composition.ts`.
 */

import { GetSendQuotaCommand, SendRawEmailCommand, type SESClient } from '@aws-sdk/client-ses';
import { composeMessage } from '@owlat/mail-message';
import { buildSesClient } from '../../emailProviders/sesIdentity';
import { withTimeout } from '../../inputGuards';
import {
	EmailErrorCode,
	httpStatusToErrorCode,
	type AccountLimitsReading,
	type EmailSendAttempt,
	type EmailSendParams,
	type SendProviderModule,
	type SesExtras,
} from '../types';
import {
	isDefiniteHttpRefusal,
	isOpenServerError,
	namesPausedAccount,
	neverConnected,
	requestFailureOf,
	unansweredAttempt,
} from '../errors';
import { sendProviderCatalogEntry } from '../catalog';
import { toComposeInput } from '../composeInput';
import { refuseNonAsciiMailbox } from '../mailboxAddresses';
import { transportEnvOptional, transportEnvRequired } from '../transportEnv';
import type { SendTransportRecord } from '../transports';

/** Upper bound on a single SES send call. Once it passes, acceptance is open. */
const SES_SEND_TIMEOUT_MS = 30_000;
const SES_QUOTA_TIMEOUT_MS = 10_000;
const SES_SEND_TIMEOUT_MESSAGE = 'SES send timed out';

// One client per CONFIGURED TRANSPORT, not one per deployment: two `ses`
// transports carry different credential triples, so caching by kind would leak
// the first instance's credentials into the second one's sends.
const cachedClients = new Map<string, SESClient>();

function getSesClient(transport: SendTransportRecord): SESClient {
	const cached = cachedClients.get(transport.id);
	if (cached) return cached;
	// Shared client builder lives in sesIdentity.buildSesClient; cache the
	// result here so the send hot path doesn't re-read env / rebuild per send.
	const client = buildSesClient({
		region: transportEnvRequired(transport, 'AWS_SES_REGION'),
		accessKeyId: transportEnvRequired(transport, 'AWS_SES_ACCESS_KEY_ID'),
		secretAccessKey: transportEnvRequired(transport, 'AWS_SES_SECRET_ACCESS_KEY'),
		// A kept-alive socket that AWS has closed while idle breaks the next send
		// with a reset, which looks the same as one after the message was taken and
		// so could not be sent again. A new connection per send rules that out.
		requestHandler: { httpsAgent: { keepAlive: false } },
	});
	cachedClients.set(transport.id, client);
	return client;
}

const statusOf = (error: Error): number | undefined =>
	(error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

/**
 * A 503 is read by its status, because a load balancer in front of SES writes
 * one without an SES error code. Every other answer is read by its code: SES
 * reports a throttle under several statuses.
 */
const codeOf = (error: Error): EmailErrorCode =>
	sesSendProvider.categorizeError(
		`${error.name}: ${error.message}`,
		statusOf(error) === 503 ? 503 : undefined
	);

/** Did AWS answer, and provably decline? An SDK error without an answer has no status. */
function isDefiniteAwsRefusal(error: Error): boolean {
	return isDefiniteHttpRefusal(codeOf(error), statusOf(error));
}

/** Does this failed request leave open whether SES took the message? */
function isOpenAwsFailure(error: Error): boolean {
	const status = statusOf(error);
	if (status === undefined) return requestFailureOf(error) === 'open';
	// Under 400 AWS accepted the call and only its answer was unreadable.
	return status < 400 || isOpenServerError(codeOf(error), status);
}

/**
 * Carries an open outcome past the SDK's retry middleware, which would send the
 * message again. The SDK retries on an error's name, code, status and `cause`,
 * so this error has none of the original's.
 */
class OpenSesOutcomeError extends Error {
	override readonly name = 'OpenSesOutcomeError';
}

export const sesSendProvider: SendProviderModule<'ses'> = {
	kind: 'ses',
	retryDelays: sendProviderCatalogEntry('ses').retryDelays,

	/**
	 * SES takes NO per-send extras, stated rather than left to a missing method.
	 *
	 * Its two candidate knobs are both decided elsewhere: the envelope sender
	 * comes from the verified identity's configured custom MAIL FROM domain, not
	 * from a per-send address (hence the catalog's `supportsCustomReturnPath:
	 * 'no'`), and SES has no idempotency surface at all — no dedup header, no
	 * dedup on Configuration-Set tags. That is why the catalog declares
	 * `deduplicatesOnIdempotencyKey: false`, and so why `sendProviderDispatch`
	 * never retries an SES post-dispatch timeout.
	 */
	buildDispatchExtras(): SesExtras {
		return {};
	},

	async sendEmail(
		transport: SendTransportRecord,
		params: EmailSendParams,
		_extras?: SesExtras
	): Promise<EmailSendAttempt> {
		let client: SESClient;
		try {
			client = getSesClient(transport);
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			return {
				success: false,
				errorMessage,
				errorCode: EmailErrorCode.AUTH_FAILED,
			};
		}

		const refused = refuseNonAsciiMailbox('Amazon SES', params);
		if (refused) return refused;

		let raw: Buffer;
		try {
			raw = composeMessage(toComposeInput(params)).raw;
		} catch (error) {
			// A composition failure never touched the wire: classify it by its text,
			// the same way SMTP and Mandrill do.
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			return { success: false, errorMessage, errorCode: this.categorizeError(errorMessage) };
		}

		try {
			// Tag every send with the Configuration Set (when configured) so SES
			// event-publishing attributes the resulting bounce/complaint/delivery
			// feedback back to this send. Undefined ⇒ the field is omitted.
			const configurationSetName = transportEnvOptional(transport, 'SES_CONFIGURATION_SET');
			const command = new SendRawEmailCommand({
				RawMessage: { Data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) },
				...(configurationSetName ? { ConfigurationSetName: configurationSetName } : {}),
			});
			// The SDK retries inside one `send`, also after a reset or a bare 500.
			// Each attempt is judged below its retry middleware, so it repeats only
			// what SES provably did not take.
			command.middlewareStack.add(
				(next) => async (args) => {
					try {
						return await next(args);
					} catch (error) {
						if (error instanceof Error && isOpenAwsFailure(error)) {
							throw new OpenSesOutcomeError(error.message);
						}
						throw error;
					}
				},
				{ step: 'finalizeRequest', priority: 'low', name: 'owlatOpenOutcome' }
			);
			// Bound the send so a stuck socket becomes a deterministic timeout the
			// catch below reports as open (SES cannot dedup a retry).
			const response = await withTimeout(
				client.send(command),
				SES_SEND_TIMEOUT_MS,
				SES_SEND_TIMEOUT_MESSAGE
			);
			const messageId = response.MessageId;

			if (!messageId) {
				return {
					success: false,
					errorMessage: 'No message ID returned from SES',
					errorCode: EmailErrorCode.AMBIGUOUS_TIMEOUT,
				};
			}

			return { success: true, id: messageId };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			const errorCode = error instanceof Error ? codeOf(error) : EmailErrorCode.UNKNOWN;
			// Everything up to the last attempt was provably not taken, so the last
			// error speaks for the whole call. An open one is only reported:
			// `sendProviderDispatch` decides from the catalog that it is terminal and
			// stamps `acceptanceUnknown`.
			if (error instanceof OpenSesOutcomeError || errorMessage === SES_SEND_TIMEOUT_MESSAGE) {
				return unansweredAttempt('open', errorMessage, errorCode);
			}
			if (neverConnected(error)) {
				return unansweredAttempt('never_connected', errorMessage, errorCode);
			}
			// An answer, or a call the SDK could not build (a malformed region).
			return {
				success: false,
				errorMessage,
				errorCode,
				...(error instanceof Error && isDefiniteAwsRefusal(error)
					? { notAccepted: true as const }
					: {}),
			};
		}
	},

	async readAccountLimits(transport: SendTransportRecord): Promise<AccountLimitsReading> {
		const quota = await withTimeout(
			getSesClient(transport).send(new GetSendQuotaCommand({})),
			SES_QUOTA_TIMEOUT_MS,
			'SES quota read timed out'
		);
		// SES writes "no limit" as -1.
		const limit = (value: number | undefined) =>
			value !== undefined && value > 0 ? value : undefined;
		return {
			maxPerSecond: limit(quota.MaxSendRate),
			maxPer24Hours: limit(quota.Max24HourSend),
			sentLast24Hours: quota.SentLast24Hours ?? 0,
		};
	},

	/**
	 * Classify an SES error. The AWS SDK throws typed errors whose `name`
	 * carries the SES error code (e.g. `Throttling`, `MessageRejected`,
	 * `MailFromDomainNotVerified`). The dispatch helper passes
	 * `${error.name}: ${error.message}` so this method matches on either.
	 */
	categorizeError(message: string, httpStatus?: number): EmailErrorCode {
		if (httpStatus !== undefined) {
			const byStatus = httpStatusToErrorCode(httpStatus);
			if (byStatus !== undefined) return byStatus;
		}

		const lower = message.toLowerCase();

		// Ahead of `MessageRejected`, the name under which SES reports a pause that
		// AWS put on the account. The exception is a pause its owner turned on, for
		// the account or for the configuration set.
		if (lower.includes('sendingpausedexception') || namesPausedAccount(message)) {
			return EmailErrorCode.ACCOUNT_PAUSED;
		}
		if (
			lower.includes('throttling') ||
			lower.includes('throttl') ||
			lower.includes('toomanyrequests') ||
			lower.includes('too many requests') ||
			lower.includes('rate exceeded')
		) {
			return EmailErrorCode.RATE_LIMIT;
		}
		if (
			lower.includes('serviceunavailable') ||
			lower.includes('internalfailure') ||
			lower.includes('internal error') ||
			lower.includes('timeout')
		) {
			return EmailErrorCode.SERVER_ERROR;
		}
		if (
			lower.includes('mailfromdomainnotverified') ||
			lower.includes('verificationmissing') ||
			lower.includes('configurationdoesnotexist') ||
			lower.includes('not verified')
		) {
			return EmailErrorCode.INVALID_SENDER;
		}
		if (
			lower.includes('accountsuspended') ||
			lower.includes('signaturedoesnotmatch') ||
			lower.includes('invalidclienttokenid') ||
			lower.includes('unrecognizedclient') ||
			lower.includes('accessdenied')
		) {
			return EmailErrorCode.AUTH_FAILED;
		}
		if (
			lower.includes('messagerejected') ||
			lower.includes('content rejected') ||
			lower.includes('spam')
		) {
			return EmailErrorCode.CONTENT_REJECTED;
		}
		if (
			lower.includes('invalidparameter') &&
			(lower.includes('destination') || lower.includes('recipient'))
		) {
			return EmailErrorCode.INVALID_RECIPIENT;
		}

		return EmailErrorCode.UNKNOWN;
	},
};

// Exported for tests that need to bypass the lazy-init cache between cases.
export function _resetSesClientCacheForTests(): void {
	cachedClients.clear();
}
