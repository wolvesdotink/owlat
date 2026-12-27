/**
 * Where one outgoing email is, read off its Send alone.
 *
 * `status` answers what the lifecycle knows; a `queued` Send can still be in four
 * very different places, and the people looking for an email ask which one. Every
 * screen that shows a Send's state takes it from here, so they cannot disagree.
 */

import { governedDeliveryDeadlineAt } from '@owlat/shared/routingReentry';
import type { Doc } from '../_generated/dataModel';
import { OWN_ARM_TRANSPORT_KIND } from '../lib/sendProviders/strategies/adaptive_mix';
import type { FallbackReason } from '../lib/validators/fallbackReason';
import type { SendWaitingReason } from '../lib/validators/sendWaiting';

export type SendStageName =
	/** Queued, and no provider has been asked yet. */
	| 'preparing'
	/** Held or deferred; `waiting` says for what and until when. */
	| 'waiting'
	/** Our own mail server took it and is delivering it. */
	| 'at_own_server'
	/** A provider may have taken it and has not confirmed that. */
	| 'awaiting_feedback'
	/** Handed to the provider or the receiving server; no delivery report yet. */
	| 'sent'
	/** The receiving server accepted it. Opens, clicks and complaints imply this. */
	| 'delivered'
	| 'bounced'
	| 'failed'
	| 'cancelled';

export interface SendStage {
	readonly stage: SendStageName;
	/** The provider that carries or carried the email. Null until one is chosen. */
	readonly providerType: string | null;
	/** Set when the fallback carried it instead of the provider the route chose. */
	readonly fallbackReason: FallbackReason | null;
	readonly waiting: {
		readonly reason: SendWaitingReason;
		readonly since: number;
		readonly nextAttemptAt: number | null;
		readonly providerType: string | null;
	} | null;
	/** When an undelivered email is given up. Null once it has left, or before a first attempt. */
	readonly deadlineAt: number | null;
}

type StageFields = Pick<
	Doc<'emailSends'>,
	'status' | 'waiting' | 'fallbackReason' | 'providerType' | 'providerMessageId' | 'firstAttemptAt'
>;

function queuedStage(send: StageFields): SendStageName {
	if (send.waiting) return send.waiting.reason === 'confirmation' ? 'awaiting_feedback' : 'waiting';
	if (send.providerMessageId === undefined) return 'preparing';
	return send.providerType === OWN_ARM_TRANSPORT_KIND ? 'at_own_server' : 'awaiting_feedback';
}

const STAGE_BY_STATUS: Record<Exclude<StageFields['status'], 'queued'>, SendStageName> = {
	sent: 'sent',
	delivered: 'delivered',
	opened: 'delivered',
	clicked: 'delivered',
	complained: 'delivered',
	bounced: 'bounced',
	failed: 'failed',
	cancelled: 'cancelled',
};

export function sendStageOf(send: StageFields): SendStage {
	const isQueued = send.status === 'queued';
	const waiting = isQueued ? send.waiting : undefined;
	return {
		stage: send.status === 'queued' ? queuedStage(send) : STAGE_BY_STATUS[send.status],
		providerType: send.providerType ?? null,
		fallbackReason: send.fallbackReason ?? null,
		waiting: waiting
			? {
					reason: waiting.reason,
					since: waiting.since,
					nextAttemptAt: waiting.nextAttemptAt ?? null,
					providerType: waiting.providerType ?? null,
				}
			: null,
		deadlineAt:
			isQueued && send.firstAttemptAt !== undefined
				? governedDeliveryDeadlineAt(send.firstAttemptAt)
				: null,
	};
}
