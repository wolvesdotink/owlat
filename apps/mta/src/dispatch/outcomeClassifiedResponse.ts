/**
 * The MEASUREMENT half of a classified SMTP response.
 *
 * A sibling of `outcomeEvent.ts` and `outcomeDeliveryDomain.ts` rather than more
 * lines in `outcome.ts` (CONVENTIONS' ~500 LOC guideline), and one subject per
 * file: the reducer decides what a response MEANS for the message, and this
 * decides what it means for the ramp's measurement of the cell.
 */

import type { SmtpFailureCategory } from '@owlat/shared/smtpBlockCategories';
import type { DispatchEffect } from './effects.js';
import type { DispatchOutcome } from './outcomeClassification.js';
import type { AttemptCtx } from './types.js';

/**
 * Whether a category refuses this one message's sender or content. A refused IP
 * identity is not one: it is about the IP whichever message met it, so every
 * attempt is evidence.
 */
export function isMessageRefusal(category: SmtpFailureCategory): boolean {
	return category === 'content_rejected' || category === 'policy_rejected';
}

/**
 * THE MEASUREMENT HALF OF A CLASSIFIED RESPONSE — one `notify_convex` effect
 * carrying the classifier's category as a TYPED field, emitted by the 4xx
 * deferral and by the 5xx hard bounce.
 *
 * WHY BOTH, and why this is not a field on `bounced`. The ramp's gate-2 block
 * clause divides refusals by classified responses. Refusals (`content_rejected`,
 * `policy_rejected`) arrive on either path, but the deferral alone carries most
 * of the denominator (greylisting, throttling, a full mailbox) — so reporting
 * only the bounce would deliver a numerator with no denominator, read as a 100%
 * block rate, and halt a healthy cell on its first refusal. That is why the
 * category travels on its own event rather than as a field on the bounce beside
 * it.
 *
 * A REFUSAL COUNTS ONCE PER MESSAGE. A refused message is retried for days, and
 * one day of retries is more than the 20 responses the block clause needs, so a
 * single strict receiver could otherwise halt a cell. Everything else counts on
 * every attempt.
 *
 * IT CARRIES NO CELL AND NO ARM, deliberately. This service knows the
 * destination provider and nothing about the stream or which arm carried the
 * recipient; that is a property of the `sendAssignments` row, and Convex resolves
 * it there through the one join every other outcome goes through. A cell guessed
 * here would be a second answer to a question that already has one.
 */
export function classifiedResponseEffects(
	outcome: Extract<DispatchOutcome, { kind: 'hard_bounce' | 'deferred' }>,
	ctx: AttemptCtx
): DispatchEffect[] {
	const { category } = outcome.classification;
	if (ctx.job.refusalReported && isMessageRefusal(category)) return [];
	return [
		{
			kind: 'notify_convex',
			event: {
				event: 'smtp.classified',
				messageId: ctx.job.messageId,
				organizationId: ctx.job.organizationId,
				destinationProvider: ctx.destination.providerKey,
				smtpCategory: category,
				timestamp: Date.now(),
			},
		},
	];
}
