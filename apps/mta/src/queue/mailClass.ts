/**
 * How urgent a queued message is, and what follows from it: the share of the
 * queue it may fill (`intakeLimit.ts`) and what it runs before.
 *
 * The class comes from the authenticated intake and the governed message type,
 * never from a field a sender can set to get ahead. A tenant can call a mass
 * mailing "transactional"; that is why transactional mail ranks below, and
 * leaves room for, personal and system mail.
 */

import type { GovernedMessageType } from '@owlat/shared';
import { mapToPriority, priorityToOrderMs } from '../intelligence/engagementPriority.js';
import type { EmailJob, IpPoolType, QueueLane } from '../types.js';

/** Most urgent first. */
export const MAIL_CLASSES = ['personal', 'transactional', 'bulk'] as const;

/**
 * `personal`: mail from a mailbox, and system mail such as password resets.
 * `bulk`: campaigns and automations.
 */
export type MailClass = (typeof MAIL_CLASSES)[number];

const LANE_CLASS: Record<QueueLane, MailClass> = {
	postbox: 'personal',
	system: 'personal',
	transactional: 'transactional',
	bulk: 'bulk',
};

/**
 * The lane of a governed message: none when its pool already says its class,
 * else the class by name. A provider route can send either type through either
 * pool, and a group has to hold one class only (see `retryOrderMs`).
 */
export function governedLane(
	messageType: GovernedMessageType,
	ipPool: IpPoolType
): QueueLane | undefined {
	const isBulk = messageType !== 'transactional';
	if (isBulk === (ipPool === 'campaign')) return undefined;
	return isBulk ? 'bulk' : 'transactional';
}

export function mailClassOf(job: Pick<EmailJob, 'ipPool' | 'queueLane'>): MailClass {
	if (job.queueLane) return LANE_CLASS[job.queueLane];
	return job.ipPool === 'campaign' ? 'bulk' : 'transactional';
}

/** The class every message of a group has; the inverse of `buildGroupKey`. */
export function mailClassOfGroup(groupId: string): MailClass {
	const prefix = groupId.slice(0, groupId.indexOf(':'));
	if (Object.hasOwn(LANE_CLASS, prefix)) return LANE_CLASS[prefix as QueueLane];
	return prefix === 'campaign' ? 'bulk' : 'transactional';
}

/**
 * Moves a class ahead of the ones below it, whenever their mail was queued: 95
 * years per step. GroupMQ scores a job `orderMs * 1000`, so two steps are close
 * to the largest that a double still orders by the millisecond.
 */
const CLASS_HEAD_START_MS: Record<MailClass, number> = {
	personal: 6e12,
	transactional: 3e12,
	bulk: 0,
};

type Queued = Pick<EmailJob, 'ipPool' | 'queueLane'>;

/**
 * GroupMQ's order for a new message, within its group and between groups: lower
 * runs first. The engagement score orders bulk mail only; in the other classes
 * a person waits, so the oldest goes first.
 */
export function intakeOrderMs(job: Queued, engagementScore?: number): number {
	const mailClass = mailClassOf(job);
	return mailClass === 'bulk'
		? priorityToOrderMs(mapToPriority(engagementScore))
		: Date.now() - CLASS_HEAD_START_MS[mailClass];
}

/**
 * The order of a message that comes back after `delayMs`: by the time it is due,
 * not by the time it was queued. It waits inside its group, and GroupMQ starts
 * nothing from a group whose first job is not due yet, so it must sort behind
 * the mail that can go before then. That holds only among messages of one class,
 * which is why every class has groups of its own.
 */
export function retryOrderMs(job: Queued, delayMs: number): number {
	return Date.now() + delayMs - CLASS_HEAD_START_MS[mailClassOf(job)];
}
