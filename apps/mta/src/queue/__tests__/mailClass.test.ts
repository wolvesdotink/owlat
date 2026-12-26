import { describe, expect, it } from 'vitest';
import type { IpPoolType, QueueLane } from '../../types.js';
import { buildGroupKey } from '../groups.js';
import { governedLane, intakeOrderMs, mailClassOf, mailClassOfGroup } from '../mailClass.js';

describe('mail classes', () => {
	const JOBS: { ipPool: IpPoolType; queueLane?: QueueLane }[] = [
		{ ipPool: 'campaign' },
		{ ipPool: 'transactional' },
		...(['postbox', 'system', 'transactional', 'bulk'] as const).flatMap((queueLane) => [
			{ ipPool: 'campaign' as const, queueLane },
			{ ipPool: 'transactional' as const, queueLane },
		]),
	];

	it.each(JOBS)('reads the class of $queueLane/$ipPool back off its group', (job) => {
		expect(mailClassOfGroup(buildGroupKey(job.ipPool, 'example.com', job.queueLane))).toBe(
			mailClassOf(job)
		);
	});

	it.each([
		['campaign', 'campaign', undefined],
		['automation', 'campaign', undefined],
		['transactional', 'transactional', undefined],
		['campaign', 'transactional', 'bulk'],
		['transactional', 'campaign', 'transactional'],
	] as const)('puts %s mail on the %s pool on lane %s', (type, pool, lane) => {
		expect(governedLane(type, pool)).toBe(lane);
	});

	it('keeps the classes apart in the order GroupMQ computes', () => {
		// enqueue.lua: (orderMs - 2024-01-01) * 1000 + a sequence number.
		const score = (job: { ipPool: IpPoolType; queueLane?: QueueLane }) =>
			(intakeOrderMs(job, 100) - 1_704_067_200_000) * 1_000;
		const personal = score({ ipPool: 'transactional', queueLane: 'postbox' });
		const transactional = score({ ipPool: 'transactional' });
		const bulk = score({ ipPool: 'campaign' });
		expect(personal).toBeLessThan(transactional);
		expect(transactional).toBeLessThan(bulk);
		// Past this a double no longer holds the sequence number.
		expect(Math.abs(personal)).toBeLessThan(Number.MAX_SAFE_INTEGER);
	});
});
