/**
 * Whether a temporary refusal is about ONE recipient: the mailbox is full or
 * receives mail faster than its provider allows, or the address could not be
 * verified. Such a reply says nothing about our IP or our sending rate, so it
 * must not slow the mail to anyone else.
 */

import type { DispatchOutcome } from '../dispatch/outcomeClassification.js';
import { dispatchOutcomeCause } from './bounceCause.js';

/**
 * RFC 3463 X.2.z (mailbox status) and the X.1.z codes about the destination
 * address. X.1.0 and X.2.0 are left out: they name no condition.
 */
const RECIPIENT_STATUS = /^[45]\.(?:2\.[1-9]\d{0,2}|1\.(?:[1-46]|10))$/;

/**
 * Only the enhanced code can prove it. The classifier's category is matched from
 * prose and cannot: `mailbox_full` also covers a full server disk (4.3.1) and an
 * exhausted sending quota, and `greylisted` covers every "try again later",
 * which receivers also say when they block our IP. Those stay signals about us.
 *
 * A 421 closes the connection whatever code follows it (RFC 5321 §3.8), and a
 * reply given before RCPT TO cannot be about the recipient.
 */
export function isMailboxRefusal(outcome: Extract<DispatchOutcome, { kind: 'deferred' }>): boolean {
	return (
		outcome.smtpCode !== 421 &&
		outcome.enhancedCode !== undefined &&
		RECIPIENT_STATUS.test(outcome.enhancedCode) &&
		dispatchOutcomeCause(outcome) === 'recipient'
	);
}
