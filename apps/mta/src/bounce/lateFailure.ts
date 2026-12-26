/**
 * The late bounce of a message this MTA keeps no delivery record of: personal
 * mail, forwards, vacation replies, mail from a mail app, and everything that
 * left through a relay, whose return address the API signs.
 *
 * One rule covers them: the signed address names the message, and the API knows
 * what the message was, so it is told under that id and decides what follows,
 * as it does for a refusal at the handover. Nothing is suppressed or trained
 * here. Some of these reports are read by a person and some block an address,
 * so only a machine-readable report that delivery has finally failed counts,
 * not a delay or an out-of-office reply, and each message is reported once.
 */

import type Redis from 'ioredis';
import { submittingMailboxOf } from '@owlat/shared/submittedMessageId';
import type { EmailJob, FinalFailure } from '../types.js';
import { reserveComplaint, type ComplaintDedupResult } from './complaintDedupStore.js';
import type { BounceEffect } from './effects.js';
import { FEEDBACK_RECORD_RETENTION_SECONDS } from './signedToken.js';
import { TransientFeedbackProcessingError } from './transientFeedbackError.js';
import type { BounceAttempt } from './types.js';

type LateFailure = FinalFailure & { messageId: string };

/** The message a verified report says has finally failed, or null. */
export function lateFailureOf(attempt: BounceAttempt): LateFailure | null {
	if (attempt.kind !== 'dsn_attributed') return null;
	const { originalMessageId, finalFailure, feedbackProvenance } = attempt.bounce;
	if (feedbackProvenance !== 'unknown' || !originalMessageId || !finalFailure) return null;
	return { ...finalFailure, messageId: originalMessageId };
}

/**
 * The recipient of mail from a mail app, for the events about it. The API has no
 * row of such a message, so it could not tell the sender who did not get it.
 */
export function submittedRecipient(job: Pick<EmailJob, 'messageId' | 'to'>): {
	recipient?: string;
} {
	return submittingMailboxOf(job.messageId) ? { recipient: job.to } : {};
}

const recipientKey = (messageId: string) => `mta:{feedback}:submitted-to:${messageId}`;

/** Keep that recipient for a late bounce, before the message leaves. */
export async function recordSubmittedRecipient(redis: Redis, job: EmailJob): Promise<void> {
	const { recipient } = submittedRecipient(job);
	if (!recipient) return;
	await redis.setex(recipientKey(job.messageId), FEEDBACK_RECORD_RETENTION_SECONDS, recipient);
}

/**
 * Hold `failure` for this attempt, so that reports arriving together or again
 * become one event. The store is the one complaints use, under names of its own.
 */
export function reserveLateFailure(
	redis: Redis,
	failure: LateFailure
): Promise<ComplaintDedupResult> {
	return reserveComplaint(redis, `late-failure:${failure.messageId}`);
}

/**
 * The event for `failure`. The report is text from outside, so only its status
 * code is passed on; the recipient comes from our own record.
 */
export async function lateFailureEffects(
	redis: Redis,
	{ messageId, status, bounceType, bounceCause }: LateFailure
): Promise<BounceEffect[]> {
	const recipient = await readSubmittedRecipient(redis, messageId);
	return [
		{
			kind: 'notify_convex',
			event: {
				event: 'bounced',
				messageId,
				bounceType,
				...(bounceCause ? { bounceCause } : {}),
				...(recipient ? { recipient } : {}),
				...(status ? { message: status } : {}),
				timestamp: Date.now(),
			},
		},
	];
}

async function readSubmittedRecipient(redis: Redis, messageId: string): Promise<string | null> {
	if (!submittingMailboxOf(messageId)) return null;
	try {
		return await redis.get(recipientKey(messageId));
	} catch (error) {
		throw new TransientFeedbackProcessingError(
			'The recipient of a submitted message is unavailable',
			error
		);
	}
}
