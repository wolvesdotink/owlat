/** Reconciled intake for producers that do not have the HTTP /send receipt protocol. */

import type Redis from 'ioredis';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import type { EmailJob } from '../types.js';
import {
	intakeReceiptKey,
	parseIntakeReceipt,
	reserveNewIntakeReceipt,
} from '../routes/sendReceipt.js';
import { isJobNotFound } from './jobNotFound.js';

export interface ReconciledIntakeOptions {
	groupId: string;
	data: EmailJob & { intakeReceiptId: string };
	/** `intakeOrderMs` of the job. GroupMQ's own default is the order of no class. */
	orderMs: number;
	delay?: number;
}

export interface ReconciledIntakeQueue {
	add(options: {
		groupId: string;
		data: EmailJob;
		jobId?: string;
		orderMs?: number;
		delay?: number;
	}): Promise<unknown>;
	/** Rejects for a job the queue does not hold. */
	getJob(jobId: string): Promise<unknown>;
}

async function markAccepted(
	redis: Redis,
	intakeReceiptId: string,
	messageId: string
): Promise<void> {
	await redis.set(
		intakeReceiptKey(intakeReceiptId),
		JSON.stringify({ state: 'accepted', messageId, acceptedAt: Date.now() }),
		'PX',
		GOVERNED_MTA_MAX_MESSAGE_AGE_MS
	);
}

/** Whether this intake is in the queue already, or was taken from it by a worker. */
export async function isIntakeCommitted(
	queue: ReconciledIntakeQueue,
	redis: Redis,
	intakeReceiptId: string,
	messageId: string
): Promise<boolean> {
	const hasReceipt = await redis.exists(intakeReceiptKey(intakeReceiptId));
	return hasReceipt === 1 && (await isCommitted(queue, redis, intakeReceiptId, messageId));
}

async function isCommitted(
	queue: ReconciledIntakeQueue,
	redis: Redis,
	intakeReceiptId: string,
	messageId: string
): Promise<boolean> {
	const receipt = parseIntakeReceipt(await redis.get(intakeReceiptKey(intakeReceiptId)));
	if (receipt?.messageId !== messageId) {
		throw new Error('Intake receipt identity is bound to another message');
	}
	if (receipt.state === 'accepted') return true;
	try {
		await queue.getJob(intakeReceiptId);
	} catch (error) {
		if (isJobNotFound(error, intakeReceiptId)) return false;
		throw error;
	}
	await markAccepted(redis, intakeReceiptId, messageId);
	return true;
}

/**
 * Enqueue one deterministic GroupMQ job and reconcile a lost add response.
 *
 * A reserved receipt without a visible job is safe to retry with the same
 * explicit job id. A visible or worker-accepted job is already committed and
 * must not be enqueued under a fresh identity.
 */
export async function enqueueReconciledIntake(
	queue: ReconciledIntakeQueue,
	redis: Redis,
	options: ReconciledIntakeOptions
): Promise<{ deduplicated: boolean }> {
	const { intakeReceiptId, messageId } = options.data;
	try {
		await reserveNewIntakeReceipt(redis, intakeReceiptId, messageId);
	} catch (error) {
		if (await isCommitted(queue, redis, intakeReceiptId, messageId)) {
			return { deduplicated: true };
		}
		const receipt = parseIntakeReceipt(await redis.get(intakeReceiptKey(intakeReceiptId)));
		if (receipt?.state !== 'reserved' || receipt.messageId !== messageId) throw error;
		// The worker refuses a job without its receipt, so a job queued now needs the
		// whole horizon and not what an old reservation has left.
		const isRenewed = await redis.pexpire(
			intakeReceiptKey(intakeReceiptId),
			GOVERNED_MTA_MAX_MESSAGE_AGE_MS
		);
		if (isRenewed !== 1) throw error;
	}

	try {
		await queue.add({
			groupId: options.groupId,
			data: options.data,
			jobId: intakeReceiptId,
			orderMs: options.orderMs,
			...(options.delay === undefined ? {} : { delay: options.delay }),
		});
		return { deduplicated: false };
	} catch (error) {
		if (await isCommitted(queue, redis, intakeReceiptId, messageId)) {
			return { deduplicated: true };
		}
		throw error;
	}
}
