/**
 * Urgent mail gets the next free slot, with a real worker on real Redis: the
 * order is a number Redis keeps as a double and Lua prints, which a mock in
 * JavaScript cannot vouch for.
 */

import { Worker, type Queue } from 'groupmq';
import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dockerRedisAvailable } from '../../__tests__/helpers/redisCluster.js';
import {
	startRedisStandaloneFixture,
	stopRedisStandaloneFixture,
	type RedisStandaloneFixture,
} from '../../__tests__/helpers/redisStandalone.js';
import type { EmailJob, IpPoolType, QueueLane } from '../../types.js';
import { buildGroupKey } from '../groups.js';
import { intakeOrderMs, retryOrderMs } from '../mailClass.js';
import { createEmailQueue } from '../setup.js';

describe.runIf(dockerRedisAvailable())('mail classes on standalone Redis', () => {
	let fixture: RedisStandaloneFixture;
	let redis: Redis;
	let queue: Queue<EmailJob>;

	beforeAll(async () => {
		fixture = await startRedisStandaloneFixture('mailclass');
		redis = fixture.client;
	});

	afterAll(async () => {
		await stopRedisStandaloneFixture(fixture);
	});

	beforeEach(async () => {
		await redis.flushall();
		queue = createEmailQueue(redis);
	});

	async function add(id: string, domain: string, ipPool: IpPoolType, queueLane?: QueueLane) {
		const data = { messageId: id, ipPool, queueLane } as EmailJob;
		await queue.add({
			groupId: buildGroupKey(ipPool, domain, queueLane),
			data,
			orderMs: intakeOrderMs(data, 100),
			jobId: id,
		});
	}

	it('orders the classes, and the mail of one class by age', async () => {
		await add('c-1', 'a.example', 'campaign');
		await add('t-1', 'b.example', 'transactional');
		await add('pb-1', 'c.example', 'transactional', 'postbox');
		await add('sys-1', 'd.example', 'transactional', 'system');
		const order = [];
		for (let i = 0; i < 4; i++) order.push((await queue.reserve())?.id);
		expect(order).toEqual(['pb-1', 'sys-1', 't-1', 'c-1']);
	});

	it('starts new mail of a domain whose retry is not due', async () => {
		const retry = { messageId: 'retry', ipPool: 'transactional', queueLane: 'postbox' } as EmailJob;
		await queue.add({
			groupId: buildGroupKey('transactional', 'a.example', 'postbox'),
			data: retry,
			orderMs: retryOrderMs(retry, 3_600_000),
			delay: 3_600_000,
			jobId: 'retry',
		});
		await add('new', 'a.example', 'transactional', 'postbox');
		expect((await queue.reserve())?.id).toBe('new');
	});

	it('runs personal mail next, not the rest of the campaign domain', async () => {
		for (let i = 1; i <= 4; i++) await add(`c-${i}`, 'a.example', 'campaign');
		const ran: string[] = [];
		const { promise: finished, resolve } = Promise.withResolvers<void>();
		const worker = new Worker<EmailJob>({
			queue,
			concurrency: 1,
			handler: async (job) => {
				ran.push(job.id);
				if (job.id === 'c-2') await add('pb-1', 'b.example', 'transactional', 'postbox');
				if (job.id === 'c-4') resolve();
			},
		});
		void worker.run();
		await finished;
		await worker.close();
		expect(ran).toEqual(['c-1', 'c-2', 'pb-1', 'c-3', 'c-4']);
	});
});
