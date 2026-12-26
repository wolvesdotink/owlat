/**
 * Who a refusal in our own SMTP session is about: our sending identity, or the
 * recipient. The rules are `@owlat/shared/bounceCause`, which DSNs and relay
 * bounces go through too; this maps the live session onto them.
 */

import type { SmtpPhase } from '@owlat/smtp-client';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import { smtpRefusalCause } from '@owlat/shared/bounceCause';
import type { DispatchOutcome } from '../dispatch/outcomeClassification.js';

/**
 * Phases that end before the server has accepted a recipient. A reply in one of
 * them cannot be about the recipient, whatever code it carries.
 */
const PRE_RECIPIENT_PHASES: ReadonlySet<SmtpPhase> = new Set<SmtpPhase>([
	'connect',
	'greeting',
	'ehlo',
	'starttls',
	'auth',
	'mail',
]);

/** Phases reached only once the server has accepted the recipient. */
const POST_RECIPIENT_PHASES: ReadonlySet<SmtpPhase> = new Set<SmtpPhase>(['data', 'data-final']);

function refusalStage(phase: SmtpPhase | undefined) {
	if (phase === undefined) return undefined;
	if (PRE_RECIPIENT_PHASES.has(phase)) return 'before-recipient';
	return POST_RECIPIENT_PHASES.has(phase) ? 'after-recipient' : undefined;
}

/**
 * The cause of a dispatch outcome: a server refusal is judged by
 * {@link smtpRefusalCause}, and a hold of our own is never the recipient's;
 * everything else (a delivery, a connection failure, an ambiguous drop) is no
 * refusal of the sender. Read both where a refusal ends
 * the message and where a retried refusal outlives the message's age limit.
 */
export function dispatchOutcomeCause(outcome: DispatchOutcome): BounceCause {
	if (outcome.kind === 'held') return 'sender';
	if (outcome.kind !== 'hard_bounce' && outcome.kind !== 'deferred') return 'recipient';
	return smtpRefusalCause({
		stage: refusalStage(outcome.smtpPhase),
		enhancedCode: outcome.enhancedCode,
		classification: outcome.classification,
	});
}
