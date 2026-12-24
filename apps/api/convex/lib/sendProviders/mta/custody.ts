/** What a failed `/send` proves about whether the MTA holds a copy of the message. */

import { isRecord } from '@owlat/shared';

/** The fetch causes that mean no connection was made, so nothing of the request left this host. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'UND_ERR_CONNECT_TIMEOUT',
]);

export function neverConnected(error: unknown): boolean {
	const cause = error instanceof Error ? error.cause : undefined;
	return isRecord(cause) && NEVER_CONNECTED_CODES.has(cause['code']);
}

/**
 * The intake answers 429 and 503 before it queues anything. Any other 5xx can
 * follow a queued job (a lost Redis reply, a gateway that gave up), and the MTA
 * deduplicates the replay.
 */
export function custodyAfterRefusal(status: number, isIntakePending: boolean) {
	if (status === 429 || status === 503) return { notAccepted: true as const };
	return isIntakePending || status >= 500 ? { acceptanceUnknown: true as const } : {};
}
