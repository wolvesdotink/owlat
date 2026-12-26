/**
 * The late bounce of an automatic forward.
 *
 * A forward is not a governed send, so it has no provenance record and its
 * bounce suppresses and trains nothing. The API answers it with a notice in the
 * mailbox that forwarded. A person reads that notice, so it is reported only
 * when the receiving side has given up, not for a delay or an out-of-office
 * reply, and once for each forward.
 */

import type Redis from 'ioredis';
import { forwardedMessageIdOf } from '@owlat/shared/forwardMessageId';
import type { BounceEffect } from './effects.js';
import { FEEDBACK_RECORD_RETENTION_SECONDS } from './signedToken.js';
import { TransientFeedbackProcessingError } from './transientFeedbackError.js';
import type { BounceAttempt } from './types.js';

interface FailedForward {
	messageId: string;
	status?: string;
}

/** The forward a verified report says has finally failed, or null. */
export function failedForwardOf(attempt: BounceAttempt): FailedForward | null {
	if (attempt.kind !== 'dsn_attributed') return null;
	const { originalMessageId: messageId, finalFailure, feedbackProvenance } = attempt.bounce;
	// A governed send has a provenance record, whatever its id looks like.
	if (feedbackProvenance !== 'unknown') return null;
	if (!messageId || !finalFailure || !forwardedMessageIdOf(messageId)) return null;
	return { messageId, ...finalFailure };
}

/** Of the report only its status code: the rest is text from outside, and the notice quotes it. */
export function forwardFailed({ messageId, status }: FailedForward): BounceEffect {
	return {
		kind: 'notify_convex',
		event: {
			event: 'bounced',
			messageId,
			bounceType: 'hard',
			...(status ? { message: status } : {}),
			timestamp: Date.now(),
		},
	};
}

const reportedKey = (messageId: string) => `mta:{feedback}:forward-failed:${messageId}`;

export async function isForwardReported(redis: Redis, forward: FailedForward): Promise<boolean> {
	try {
		return (await redis.exists(reportedKey(forward.messageId))) === 1;
	} catch (error) {
		throw new TransientFeedbackProcessingError('Reported forwards are unavailable', error);
	}
}

/** Called after the webhook is durable, so that a failed try is reported again. */
export async function markForwardReported(redis: Redis, forward: FailedForward): Promise<void> {
	await redis.setex(reportedKey(forward.messageId), FEEDBACK_RECORD_RETENTION_SECONDS, '1');
}
