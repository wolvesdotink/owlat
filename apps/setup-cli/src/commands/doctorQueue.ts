/** What `owlat doctor` says about the MTA's queue, read from its health body. */

import { isRecord } from '@owlat/shared';
import type { DoctorFinding } from '../lib/doctorReport';
import { doctorText, trusted } from '../lib/doctorText';

/**
 * The retry ladder's one unowned structure.
 *
 * A GroupMQ `:delayed` member whose job hash is gone can never be delivered and
 * is removed by nothing, so it accrues silently until Redis runs out of memory.
 * ADDITIVE-ONLY: an MTA that predates the probe reports no `queue` block, and
 * that must read as "nothing to say", never as a failure.
 */
export function evaluateMtaQueueHealth(value: unknown): DoctorFinding[] {
	if (!isRecord(value)) return [];
	const queue = isRecord(value['queue']) ? value['queue'] : null;
	if (!queue || typeof queue['status'] !== 'string') return [];
	if (queue['status'] !== 'orphaned') return [];
	const orphaned = typeof queue['orphaned'] === 'number' ? queue['orphaned'] : 0;
	const sampled = typeof queue['sampled'] === 'number' ? queue['sampled'] : 0;
	const overdue = typeof queue['overdue'] === 'number' ? queue['overdue'] : 0;
	return [
		{
			check: 'mta.queue_leak',
			ok: false,
			message: doctorText`MTA retry queue is leaking — ${orphaned} of ${sampled} sampled overdue jobs have no message left to send, out of ${overdue} overdue. These grow until Redis runs out of memory; capture \`owlat logs mta\` and report this.`,
		},
	];
}

/**
 * Mail the MTA refuses because its queue is full. Bulk mail has the lowest limit,
 * so a refused transactional or personal message means bulk mail is refused too,
 * and only the most serious case is reported. An MTA that reports no `intake`
 * has nothing to say.
 */
export function evaluateMtaQueueIntake(value: unknown): DoctorFinding[] {
	const queue = isRecord(value) && isRecord(value['queue']) ? value['queue'] : null;
	const intake = queue && isRecord(queue['intake']) ? queue['intake'] : null;
	if (!queue || !intake) return [];
	const isFull = (mailClass: string) => {
		const share = intake[mailClass];
		return isRecord(share) && share['isFull'] === true;
	};
	const waiting = typeof queue['waiting'] === 'number' ? queue['waiting'] : 0;
	const next =
		'Messages leave the queue as they are delivered; if the number does not fall, look at the other SEND PATH rows and `owlat logs mta`.';
	if (isFull('personal')) {
		return [
			{
				check: 'mta.queue_full',
				ok: false,
				message: doctorText`MTA queue is full — ${waiting} messages wait and all new mail is refused, password resets included. ${trusted(next)}`,
			},
		];
	}
	if (isFull('transactional')) {
		return [
			{
				check: 'mta.queue_full',
				ok: false,
				message: doctorText`MTA queue is full for transactional and campaign mail — ${waiting} messages wait. Personal mail and password resets are still accepted. ${trusted(next)}`,
			},
		];
	}
	if (isFull('bulk')) {
		return [
			{
				check: 'mta.bulk_queue_full',
				ok: false,
				message: doctorText`MTA queue is full for campaigns and automations — ${waiting} messages wait. New ones go out once there is room; other mail is still accepted. ${trusted(next)}`,
			},
		];
	}
	return [];
}
