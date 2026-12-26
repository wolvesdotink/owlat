import { deferralExhaustedBy } from './sendRetryPlan';
import type { DeliveryHold, SendWorkerOutcome } from './workerOutcome';

/**
 * How a deferral that ran out of budget is recorded: by what it was waiting
 * for, so the Send says why it never went out. A hold spends no routing
 * attempts, so only the deadline can end one.
 */
const EXHAUSTED_HOLD_FAILURE = {
	routing_policy: {
		message:
			'Delivery stayed on hold (an open delivery safety circuit or an unavailable relay) until the delivery deadline passed',
		code: 'DELIVERY_HOLD_EXPIRED',
	},
	mta_unreachable: {
		message: 'The mail server could not be reached before the delivery deadline passed',
		code: 'MTA_UNREACHABLE',
	},
	mta_busy: {
		message: 'The mail server had too much mail waiting until the delivery deadline passed',
		code: 'MTA_BUSY',
	},
	no_sending_ip: {
		message: 'The mail server had no address it could send from until the delivery deadline passed',
		code: 'NO_SENDING_IP',
	},
	sending_suspended: {
		message: 'Sending stayed suspended for this workspace until the delivery deadline passed',
		code: 'SENDING_SUSPENDED',
	},
	campaign_paused: {
		message: 'The campaign stayed paused until the delivery deadline passed',
		code: 'CAMPAIGN_PAUSED',
	},
	relay_throttled: {
		message:
			'The delivery provider kept declining the message for its rate limit until the delivery deadline passed',
		code: 'RELAY_RATE_LIMITED',
	},
	relay_quota_used: {
		message:
			"The delivery provider's sending quota stayed used up until the delivery deadline passed",
		code: 'RELAY_RATE_LIMITED',
	},
	relay_account_paused: {
		message:
			'The delivery provider kept sending paused for the account until the delivery deadline passed',
		code: 'RELAY_ACCOUNT_PAUSED',
	},
	relay_unavailable: {
		message:
			'The delivery provider stayed temporarily unavailable until the delivery deadline passed',
		code: 'RELAY_UNAVAILABLE',
	},
	relay_refused: {
		message:
			'The fallback provider refused the sender domain or the login until the delivery deadline passed',
		code: 'RELAY_REFUSED',
	},
} as const satisfies Record<DeliveryHold, { message: string; code: string }>;

const EXHAUSTED_DEFERRAL_FAILURE = {
	attempts: {
		message: 'Delivery was deferred on every routing attempt until the retry limit ran out',
		code: 'ROUTING_RETRY_LIMIT_EXHAUSTED',
	},
	deadline: {
		message: 'Delivery was deferred until the delivery deadline passed',
		code: 'DELIVERY_DEADLINE_EXPIRED',
	},
} as const;

export function exhaustedDeferralFailure(
	outcome: Extract<SendWorkerOutcome, { kind: 'deferred' }>,
	now: number
): { readonly message: string; readonly code: string } {
	return outcome.hold !== undefined
		? EXHAUSTED_HOLD_FAILURE[outcome.hold]
		: EXHAUSTED_DEFERRAL_FAILURE[deferralExhaustedBy(outcome, now)];
}
