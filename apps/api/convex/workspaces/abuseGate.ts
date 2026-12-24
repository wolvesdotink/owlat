/**
 * Abuse gate (module) — single reader of `instanceSettings.abuseStatus`
 * for sending-allowed predicates. Sibling of **Abuse status (module)**
 * (which owns the writes).
 *
 * Its surfaces:
 *   - requireSendingAllowed(ctx) — mutation-hot-path; throws ConvexError
 *                                 on `suspended` / `banned`.
 *   - sendingStopScope(settings)  — pure; what is stopped: marketing mail
 *                                 alone, everything, or nothing.
 *   - isStreamSendingAllowed(settings, stream) — the same as a yes or no for
 *                                 one kind of mail.
 *
 * Replaces the pre-deepening `lib/abuseHelpers.ts` (same two functions
 * lived there). Co-located with `abuseStatus.ts` so the gate semantics
 * sit alongside the legal-edges graph.
 */

import type { DatabaseReader, MutationCtx } from '../_generated/server';
import { throwInvalidState } from '../_utils/errors';
import type { Doc } from '../_generated/dataModel';
import { streamOf, type MailStream } from '../analytics/reputationEnforcement';

/**
 * How often held marketing mail asks again whether sending is allowed. The
 * reputation enforcement that suspends runs hourly, and a lift is a manual
 * operator action, so checking faster than this only adds scheduler work for
 * every message held.
 */
export const SENDING_HOLD_RECHECK_MS = 15 * 60 * 1000;

/** Why marketing mail is held right now. */
export interface SendingHold {
	readonly status: 'suspended' | 'banned';
}

/**
 * The hold a suspended or banned deployment puts on marketing mail that has
 * not left yet (the campaign walker and the worker's last gate), or `null`
 * when sending is allowed. `warned` holds nothing.
 *
 * A hold, not a refusal: the mail waits and goes out once the status returns
 * to allowed. Transactional mail is not held here; its intake gate
 * (`delivery/sendIntakeGates.ts`) refuses new sends while everything is
 * stopped, and transactional mail already queued is delivered.
 */
export async function readSendingHold(db: DatabaseReader): Promise<SendingHold | null> {
	const settings = await db.query('instanceSettings').first();
	const status = settings?.abuseStatus;
	if (status === 'suspended' || status === 'banned') return { status };
	return null;
}

/** What a suspension or ban stops: marketing mail alone, or every kind. */
export type SendingStopScope = 'marketing' | 'all';

/** The settings fields that say what is stopped. */
export type SendingStopState = Partial<
	Pick<Doc<'instanceSettings'>, 'abuseStatus' | 'abuseStatusTrigger'>
>;

/**
 * What the abuse status stops right now, or `null` when sending is allowed (a
 * missing row or status counts as `clean`).
 *
 * Only a suspension the reputation check made on marketing numbers leaves
 * transactional mail and replies running. One it made on transactional
 * numbers, one without a stored trigger (a platform admin's), and a ban stop
 * everything.
 */
export function sendingStopScope(
	settings: SendingStopState | null | undefined
): SendingStopScope | null {
	if (settings?.abuseStatus === 'banned') return 'all';
	if (settings?.abuseStatus !== 'suspended') return null;
	const trigger = settings.abuseStatusTrigger;
	return trigger !== undefined && streamOf(trigger) === 'marketing' ? 'marketing' : 'all';
}

/** Whether mail of this stream may be sent under the current abuse status. */
export function isStreamSendingAllowed(
	settings: SendingStopState | null | undefined,
	stream: MailStream
): boolean {
	const scope = sendingStopScope(settings);
	return scope === null || (scope === 'marketing' && stream === 'transactional');
}

/**
 * Mutation-context helper: fetches `instanceSettings` and throws
 * `ConvexError` on `suspended` / `banned`. Used in send-path hot
 * spots (campaigns/send, transactional/send) so the gate check is one
 * line per call site.
 *
 * Unlike billing checks, this always runs — no feature flag.
 */
export async function requireSendingAllowed(ctx: MutationCtx): Promise<void> {
	const settings = await ctx.db.query('instanceSettings').first();
	const status = settings?.abuseStatus;

	if (status === 'suspended') {
		throwInvalidState(
			'Sending is suspended on this instance. An operator can lift it in the operator console.'
		);
	}

	if (status === 'banned') {
		throwInvalidState(
			'Sending is permanently disabled on this instance. An operator can lift it in the operator console.'
		);
	}
}
