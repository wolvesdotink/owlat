/**
 * How much mail may wait in the queue. The hard limit protects Redis, which
 * holds every queued message in memory. Bulk mail stops below it, and
 * transactional mail a little later, so a campaign or a mass mailing leaves room
 * for the mail a person waits for.
 */

import type { Queue } from 'groupmq';
import { logger } from '../monitoring/logger.js';
import type { EmailJob } from '../types.js';
import type { MailClass } from './mailClass.js';

/**
 * A class is refused while more messages than this wait, of all classes
 * together. A message that was accepted always keeps its place: retries are
 * queued without asking.
 */
export const QUEUE_LIMITS: Record<MailClass, number> = {
	personal: 10_000,
	transactional: 9_000,
	bulk: 8_000,
};

/** How old a queue depth may be when it decides whether mail is refused. */
const QUEUE_DEPTH_MAX_AGE_MS = 1_000;

type CountedQueue = Pick<Queue<EmailJob>, 'getWaitingCount'>;

interface QueueDepthRead {
	readAt: number;
	depth: Promise<number>;
}
const queueDepthReads = new WeakMap<object, QueueDepthRead>();

/**
 * The queue's waiting depth, read from Redis at most once per
 * {@link QUEUE_DEPTH_MAX_AGE_MS}. GroupMQ counts one set per recipient domain in
 * a script that blocks Redis, so counting for every message makes a campaign's
 * intake slower the more domains are already waiting. The limits are soft: a
 * second of intake past one does no harm. A failed read is not kept.
 *
 * GroupMQ keeps a delayed job in its group, so retries are part of the count.
 */
async function recentQueueDepth(queue: CountedQueue): Promise<number> {
	const now = performance.now();
	const last = queueDepthReads.get(queue);
	if (last && now - last.readAt < QUEUE_DEPTH_MAX_AGE_MS) return last.depth;
	const read: QueueDepthRead = { readAt: now, depth: queue.getWaitingCount() };
	queueDepthReads.set(queue, read);
	read.depth.catch(() => {
		if (queueDepthReads.get(queue) === read) queueDepthReads.delete(queue);
	});
	return read.depth;
}

/** Whether the queue holds too much to take one more message of this class. */
export async function isIntakeFull(queue: CountedQueue, mailClass: MailClass): Promise<boolean> {
	try {
		return (await recentQueueDepth(queue)) > QUEUE_LIMITS[mailClass];
	} catch (err) {
		// An enqueue on the same Redis decides; refusing here would only add a cause.
		logger.warn({ err }, 'Queue depth could not be read; accepting without a limit');
		return false;
	}
}
