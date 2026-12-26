/** What a refusal by the chosen transport means for the message it declined. */

import {
	EmailErrorCode,
	isRetryableErrorCode,
	namesUsedUpQuota,
	type EmailSendAttempt,
} from '../lib/sendProviders/errors';
import type { DeliveryHold } from './workerOutcome';

type FailedAttempt = Extract<EmailSendAttempt, { success: false }>;

/**
 * The hold for a transport that said "not now" and provably holds no copy, or null
 * for every other refusal. A daily quota or a full mail server queue frees up over
 * hours, which eight routing attempts would not outlast.
 */
export function temporaryRefusalHold(
	result: FailedAttempt,
	isOwnServer: boolean
): DeliveryHold | null {
	if (!result.notAccepted || !isRetryableErrorCode(result.errorCode)) return null;
	const isLimit = result.errorCode === EmailErrorCode.RATE_LIMIT;
	if (isOwnServer) return isLimit ? 'mta_busy' : 'mta_unreachable';
	if (result.errorCode === EmailErrorCode.ACCOUNT_PAUSED) return 'relay_account_paused';
	if (!isLimit) return 'relay_unavailable';
	return namesUsedUpQuota(result.errorMessage) ? 'relay_quota_used' : 'relay_throttled';
}

/**
 * Did a relay refuse the deployment rather than the message: the From domain is
 * not set up there, or it did not accept the login? Nothing is wrong with the
 * message, so a fallback that answers this must not end it.
 */
export function isDefiniteRelayRefusal(result: FailedAttempt): boolean {
	return (
		(result.errorCode === EmailErrorCode.INVALID_SENDER ||
			result.errorCode === EmailErrorCode.AUTH_FAILED) &&
		result.acceptanceUnknown !== true
	);
}
