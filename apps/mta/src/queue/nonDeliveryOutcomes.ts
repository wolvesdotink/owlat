/**
 * Terminal outcomes for a job that never opened an SMTP conversation.
 *
 * A screened or suppressed message is dropped by the pipeline before dispatch,
 * and an over-age message is given up on between deferrals. Neither reached
 * the wire, which is what these two paths have in common and why they share a
 * module: both must emit exactly one Convex terminal callback whose payload is
 * a function of durable job state (the protected outbox compares payloads
 * byte-for-byte, so a replay that stamps a fresh clock dead-letters the job),
 * and both must hand back the warming slot and half-open breaker probe they
 * reserved but never spent.
 */

import type { ReservedJob } from 'groupmq';
import type Redis from 'ioredis';
import type { MtaConfig } from '../config.js';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import type { EmailJob } from '../types.js';
import type { DeliveryEvent } from '../monitoring/deliveryLogger.js';
import type { DispatchEffect } from '../dispatch/effects.js';
import { applyEffects } from '../dispatch/effects.js';
import type { PipelineResult } from '../dispatch/pipeline.js';
import type { BasePhaseCtx } from '../dispatch/types.js';
import { submittedRecipient } from '../bounce/lateFailure.js';
import { logger } from '../monitoring/logger.js';
import { messageExpiresAt } from './deferPolicy.js';
import { releaseJobContent } from './contentStore.js';
import { releaseRoutingReservations } from './routingReservations.js';

type DropResult = Extract<PipelineResult<BasePhaseCtx>, { kind: 'drop' }>;

/**
 * Emit the terminal expired-bounce once the message has expired.
 * Recorded as a soft bounce (the message kept being transiently deferred) so
 * downstream bounce handling treats it as a give-up rather than a permanent
 * address failure. `bounceCause` is the cause of the deferral that hit the age
 * limit: a receiver still refusing our sending identity must not count toward
 * the recipient's soft-bounce escalation.
 */
export async function emitExpiredBounce(
	job: ReservedJob<EmailJob>,
	deps: { redis: Redis; config: MtaConfig },
	domain: string,
	providerKey: DestinationProviderKey,
	ageMs: number,
	reason: string,
	bounceCause: BounceCause = 'recipient'
): Promise<void> {
	const data = job.data;
	// Anchor the terminal notification to the job's own expiry deadline rather
	// than the observing run's wall clock, so every replay rebuilds it exactly.
	const expiredAt = messageExpiresAt(job, deps.config.maxMessageAgeMs);
	// A message can reach the queue just after its own deadline.
	const lifetimeMs = Math.max(0, expiredAt - (data.firstEnqueuedAt ?? job.timestamp));
	logger.warn(
		{ messageId: data.messageId, to: data.to, domain, ageMs, reason },
		'Message expired — giving up with expired-bounce'
	);

	const effects: DispatchEffect[] = [
		{
			kind: 'log_delivery_event',
			event: {
				messageId: data.messageId,
				to: data.to,
				from: data.from,
				orgId: data.organizationId,
				status: 'expired',
				bounceType: 'soft',
				domain,
				provider: providerKey,
				pool: data.ipPool,
				reason: `Expired after ${ageMs}ms: ${reason}`,
			},
		},
		{
			kind: 'notify_convex',
			event: {
				event: 'bounced',
				messageId: data.messageId,
				...submittedRecipient(data),
				organizationId: data.organizationId,
				deliveryDomain: data.deliveryDomain,
				...(data.correlationId ? { correlationId: data.correlationId } : {}),
				bounceType: 'soft',
				...(bounceCause === 'sender' ? { bounceCause: 'sender' as const } : {}),
				message: `Message expired after ${lifetimeMs}ms without delivery`,
				timestamp: expiredAt,
			},
		},
	];

	await applyEffects(effects, deps);
	// Nothing reached the wire, so holding the slot burns real capacity for the
	// rest of the UTC day on exactly the warming IPs that can least afford it.
	await settleUnsent(data, deps);
}

/**
 * Give up on a message whose defer ladder ran away.
 *
 * Reached only when a message has asked for more successors than any honest
 * retry ladder could need before it expires (see `deferBudget.ts`), which means
 * the ladder is advancing faster than the delays it asked for. Minting one more
 * successor would feed the runaway, so this is terminal — reported like the
 * max-age give-up, as a soft bounce, because the message genuinely kept being
 * deferred and never reached the wire.
 *
 * The Convex payload is anchored to the message's own first enqueue rather than
 * to this run's clock: the protected outbox compares payloads byte-for-byte, so
 * a replay has to rebuild exactly the same one. `successors` is quoted in it
 * for the same reason it is durable — `deferBudget.ts` stops counting one past
 * the cap, so every replay of a refused claim reports the same number.
 */
export async function emitRunawayDeferBounce(
	job: ReservedJob<EmailJob>,
	deps: { redis: Redis; config: MtaConfig },
	domain: string,
	providerKey: DestinationProviderKey,
	successors: number,
	reason: string,
	bounceCause: BounceCause = 'recipient'
): Promise<void> {
	const data = job.data;
	const startedAt = data.firstEnqueuedAt ?? job.timestamp;
	logger.error(
		{ messageId: data.messageId, to: data.to, domain, successors, reason },
		'Defer ladder runaway — giving up instead of enqueuing another successor'
	);

	const effects: DispatchEffect[] = [
		{
			kind: 'log_delivery_event',
			event: {
				messageId: data.messageId,
				to: data.to,
				from: data.from,
				orgId: data.organizationId,
				status: 'expired',
				bounceType: 'soft',
				domain,
				provider: providerKey,
				pool: data.ipPool,
				reason: `Defer ladder runaway after ${successors} re-enqueues: ${reason}`,
			},
		},
		{
			kind: 'notify_convex',
			event: {
				event: 'bounced',
				messageId: data.messageId,
				...submittedRecipient(data),
				organizationId: data.organizationId,
				deliveryDomain: data.deliveryDomain,
				...(data.correlationId ? { correlationId: data.correlationId } : {}),
				bounceType: 'soft',
				...(bounceCause === 'sender' ? { bounceCause: 'sender' as const } : {}),
				message: `Message was deferred ${successors} times without delivery`,
				timestamp: startedAt,
			},
		},
	];

	await applyEffects(effects, deps);
	await settleUnsent(data, deps);
}

/**
 * What Convex records for each drop. An unsubscribed contact's withdrawn
 * marketing message is `RECIPIENT_UNSUBSCRIBED`, the code Convex's own
 * pre-dispatch gate records, so the send reads "not sent: unsubscribed" and no
 * `email.failed` webhook fires for it. None of them is a bounce.
 */
const DROP_FAILURE: Record<DropResult['status'], { message: string; errorCode: string }> = {
	// The screening reason carries a live rspamd score, which is re-evaluated on
	// a replay and would break the outbox payload comparison. The exact score
	// stays in the delivery log.
	screened: { message: 'Content screening rejected the message', errorCode: 'CONTENT_SCREENED' },
	suppressed: { message: 'Recipient suppressed by MTA policy', errorCode: 'RECIPIENT_SUPPRESSED' },
	unsubscribed: {
		message: 'Contact unsubscribed from marketing before delivery',
		errorCode: 'RECIPIENT_UNSUBSCRIBED',
	},
};

/**
 * Apply the side effects for a pipeline drop. Status-specific:
 *   - `screened`: warn log, Prometheus rejected-counter inc, delivery log.
 *   - `suppressed`, `unsubscribed`: info log, delivery log.
 */
export async function handleDrop(
	piped: DropResult,
	job: EmailJob,
	deps: { redis: Redis; config: MtaConfig },
	drop: {
		domain: string;
		providerKey: DestinationProviderKey;
		/** Stable across replays — the protected outbox compares payloads exactly. */
		droppedAt: number;
	}
): Promise<void> {
	const { domain, providerKey, droppedAt } = drop;
	const effects: DispatchEffect[] = [];

	if (piped.status === 'screened') {
		logger.warn(
			{ messageId: job.messageId, to: job.to, reason: piped.reason },
			'Content screening rejected'
		);
		if (job.deliveryDomain !== 'member_test') {
			effects.push({
				kind: 'metrics_counter_inc',
				pool: job.ipPool,
				isp: providerKey,
				outcome: 'rejected',
			});
		}
	} else if (piped.status === 'unsubscribed') {
		logger.info(
			{ messageId: job.messageId, to: job.to },
			'Recipient unsubscribed from marketing — withdrawing queued message'
		);
	} else {
		logger.info({ messageId: job.messageId, to: job.to }, 'Recipient suppressed — skipping');
	}

	effects.push({
		kind: 'log_delivery_event',
		event: buildDropEvent(piped, job, domain, providerKey),
	});
	effects.push({
		kind: 'notify_convex',
		event: {
			event: 'failed',
			messageId: job.messageId,
			...submittedRecipient(job),
			organizationId: job.organizationId,
			deliveryDomain: job.deliveryDomain,
			...(job.correlationId ? { correlationId: job.correlationId } : {}),
			...DROP_FAILURE[piped.status],
			timestamp: droppedAt,
		},
	});

	await applyEffects(effects, deps);
	// Every drop ends the message before any SMTP conversation,
	// so the reserved warming slot and half-open probe were never consumed.
	await settleUnsent(job, deps);
}

/**
 * End a message whose stored content is gone. Waiting would not bring it back,
 * so the author hears about it now. The recipient did nothing wrong: this is a
 * failed send, not a bounce.
 */
export async function emitContentMissing(
	job: ReservedJob<EmailJob>,
	deps: { redis: Redis; config: MtaConfig },
	domain: string,
	providerKey: DestinationProviderKey
): Promise<void> {
	const data = job.data;
	const message = 'The stored message is no longer available, so it was not sent';
	logger.error({ messageId: data.messageId, to: data.to, domain }, message);
	await applyEffects(
		[
			{
				kind: 'log_delivery_event',
				event: {
					messageId: data.messageId,
					to: data.to,
					from: data.from,
					orgId: data.organizationId,
					status: 'expired',
					domain,
					provider: providerKey,
					pool: data.ipPool,
					reason: message,
				},
			},
			{
				kind: 'notify_convex',
				event: {
					event: 'failed',
					messageId: data.messageId,
					...submittedRecipient(data),
					organizationId: data.organizationId,
					deliveryDomain: data.deliveryDomain,
					...(data.correlationId ? { correlationId: data.correlationId } : {}),
					message,
					errorCode: 'CONTENT_UNAVAILABLE',
					timestamp: data.firstEnqueuedAt ?? job.timestamp,
				},
			},
		],
		deps
	);
	await settleUnsent(data, deps);
}

/** Hand back what a message reserved or stored when it ends without a delivery. */
async function settleUnsent(
	job: EmailJob,
	deps: { redis: Redis; config: MtaConfig }
): Promise<void> {
	await releaseRoutingReservations(job, deps);
	await releaseJobContent(deps.redis, job);
}

function buildDropEvent(
	piped: DropResult,
	job: EmailJob,
	domain: string,
	providerKey: DestinationProviderKey
): DeliveryEvent {
	const base: DeliveryEvent = {
		messageId: job.messageId,
		to: job.to,
		from: job.from,
		orgId: job.organizationId,
		status: piped.status,
		domain,
		provider: providerKey,
		pool: job.ipPool,
	};
	if (piped.status === 'screened') {
		return { ...base, reason: piped.reason };
	}
	return base;
}
