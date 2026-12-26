/** The content store's scripts on real Redis, which runs them and its expiries itself. */
import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dockerRedisAvailable } from '../../__tests__/helpers/redisCluster.js';
import {
	startRedisStandaloneFixture,
	stopRedisStandaloneFixture,
	type RedisStandaloneFixture,
} from '../../__tests__/helpers/redisStandalone.js';
import {
	acceptContentHolder,
	CONTENT_STORE_LIMITS,
	ContentStoreFullError,
	putContent,
	readContent,
	readContentPrefix,
	releaseContent,
	UPLOAD_HOLD_MS,
} from '../contentStore.js';

describe.runIf(dockerRedisAvailable())('content store on standalone Redis', () => {
	let fixture: RedisStandaloneFixture;
	let redis: Redis;

	beforeAll(async () => {
		fixture = await startRedisStandaloneFixture('content');
		redis = fixture.client;
	});
	afterAll(async () => {
		await stopRedisStandaloneFixture(fixture);
	});
	beforeEach(async () => {
		await redis.flushall();
	});

	it('keeps binary content for its accepted holder and leaves nothing behind', async () => {
		const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0xc3, 0x28]);
		const id = await putContent(redis, bytes, ['a', 'b'], UPLOAD_HOLD_MS, 'personal');
		expect(await redis.pttl(`mta:{content}:data:${id}`)).toBeLessThanOrEqual(UPLOAD_HOLD_MS);

		expect(await acceptContentHolder(redis, id, 'a')).toBe(true);
		expect(await acceptContentHolder(redis, id, 'c')).toBe(false);
		expect(await redis.pttl(`mta:{content}:data:${id}`)).toBeGreaterThan(UPLOAD_HOLD_MS);
		expect(await readContent(redis, id)).toEqual(bytes);
		expect(await readContentPrefix(redis, 'f'.repeat(64), 10)).toBeNull();

		await releaseContent(redis, id, 'a');
		await releaseContent(redis, id, 'b');
		expect(await redis.keys('mta:{content}:*')).toEqual(['mta:{content}:total']);
		expect(await redis.get('mta:{content}:total')).toBe('0');
	});

	it('counts content that expired as gone', async () => {
		const half = (fill: number) => Buffer.alloc(CONTENT_STORE_LIMITS.personal / 2 + 1, fill);
		const id = await putContent(redis, half(1), ['a'], UPLOAD_HOLD_MS, 'personal');
		await expect(
			putContent(redis, half(2), ['b'], UPLOAD_HOLD_MS, 'personal')
		).rejects.toBeInstanceOf(ContentStoreFullError);
		// What the deadline leaves: the data and holders expired, the index entry past due.
		await redis.del(`mta:{content}:data:${id}`, `mta:{content}:holders:${id}`);
		await redis.zadd('mta:{content}:index', Date.now() - 1, id);
		await expect(
			putContent(redis, half(2), ['b'], UPLOAD_HOLD_MS, 'personal')
		).resolves.toHaveLength(64);
	});
});
