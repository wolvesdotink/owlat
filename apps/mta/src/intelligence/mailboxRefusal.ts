/**
 * Whether a temporary refusal is about ONE recipient's mailbox: it is full, or
 * it receives mail faster than its provider allows. Such a reply says nothing
 * about our IP, our sending rate or the recipient's domain, so it must not slow
 * the mail to anyone else.
 */

import type { DispatchOutcome } from '../dispatch/outcomeClassification.js';
import { dispatchOutcomeCause } from './bounceCause.js';

/** RFC 3463 X.2.z, mailbox status. X.2.0 is left out: it names no condition. */
const MAILBOX_STATUS = /^[45]\.2\.[1-9]\d{0,2}$/;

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
		MAILBOX_STATUS.test(outcome.enhancedCode) &&
		dispatchOutcomeCause(outcome) === 'recipient'
	);
}
