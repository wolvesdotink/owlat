/** The shared message store: one copy per send, gone with its last job, bounded. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RedisMock from 'ioredis-mock';
import type Redis from 'ioredis';
import {
	ACCEPTED_HOLD_MS,
	acceptContentHolder,
	CONTENT_STORE_MAX_BYTES,
	ContentMissingError,
	ContentStoreFullError,
	putContent,
	readContent,
	readContentPrefix,
	releaseContent,
	UPLOAD_HOLD_MS,
} from '../contentStore.js';

vi.mock('../../monitoring/logger.js', () => ({ logger: { warn: vi.fn() } }));

const NOW = 1_800_000_000_000;
let redis: Redis;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	redis = new RedisMock() as unknown as Redis;
	await redis.flushall();
});
afterEach(() => vi.useRealTimers());

const dataKeys = () => redis.keys('mta:{content}:data:*');
const deadlineOf = async (id: string) => Number(await redis.zscore('mta:{content}:index', id));

describe('message content store', () => {
	it('stores one copy of any bytes for all holders', async () => {
		const bytes = Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a, 0xc3, 0x28]);
		const id = await putContent(redis, bytes, ['a', 'b'], UPLOAD_HOLD_MS);
		expect(await putContent(redis, bytes, ['c'], UPLOAD_HOLD_MS)).toBe(id);

		expect(await dataKeys()).toHaveLength(1);
		expect(await readContent(redis, id)).toEqual(bytes);
		expect(await readContentPrefix(redis, id, 2)).toEqual(bytes.subarray(0, 2));
	});

	it('deletes the content with its last holder', async () => {
		const id = await putContent(redis, Buffer.from('m'), ['a', 'b'], UPLOAD_HOLD_MS);
		await releaseContent(redis, id, 'a');
		await releaseContent(redis, id, 'a');
		expect((await readContent(redis, id)).toString()).toBe('m');

		await releaseContent(redis, id, 'b');
		await expect(readContent(redis, id)).rejects.toBeInstanceOf(ContentMissingError);
		expect(await redis.get('mta:{content}:total')).toBe('0');
	});

	it('keeps the content for an accepted job and falls back to the short hold after it', async () => {
		const id = await putContent(redis, Buffer.from('m'), ['a', 'refused'], UPLOAD_HOLD_MS);
		expect(await deadlineOf(id)).toBe(NOW + UPLOAD_HOLD_MS);

		expect(await acceptContentHolder(redis, id, 'a')).toBe(true);
		expect(await deadlineOf(id)).toBe(NOW + ACCEPTED_HOLD_MS);

		// Another upload of the same message must not shorten the accepted job's hold.
		await putContent(redis, Buffer.from('m'), ['a'], UPLOAD_HOLD_MS);
		expect(await deadlineOf(id)).toBe(NOW + ACCEPTED_HOLD_MS);

		await releaseContent(redis, id, 'a');
		expect(await deadlineOf(id)).toBe(NOW + UPLOAD_HOLD_MS);
	});

	it('accepts only a holder the content was stored for', async () => {
		const id = await putContent(redis, Buffer.from('m'), ['a'], UPLOAD_HOLD_MS);
		expect(await acceptContentHolder(redis, id, 'someone-else')).toBe(false);
		expect(await acceptContentHolder(redis, 'f'.repeat(64), 'a')).toBe(false);
	});

	it('refuses content past the budget and takes it again once older content expired', async () => {
		const half = (fill: number) => Buffer.alloc(CONTENT_STORE_MAX_BYTES / 2 + 1, fill);
		await putContent(redis, half(1), ['a'], UPLOAD_HOLD_MS);
		await expect(putContent(redis, half(2), ['b'], UPLOAD_HOLD_MS)).rejects.toBeInstanceOf(
			ContentStoreFullError
		);

		vi.setSystemTime(NOW + UPLOAD_HOLD_MS + 1);
		await expect(putContent(redis, half(2), ['b'], UPLOAD_HOLD_MS)).resolves.toHaveLength(64);
	});
});
