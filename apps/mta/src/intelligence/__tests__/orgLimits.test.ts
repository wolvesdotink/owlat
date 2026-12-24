import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';
import { check, checkAndIncrement, setOrgLimits, getOrgUsage, setDefaults } from '../orgLimits.js';
import { throttleStateKey } from '../domainThrottle.js';
import { mainPipeline } from '../../dispatch/phases/index.js';
import { runPipeline } from '../../dispatch/pipeline.js';
import { makeDispatchCtx } from '../../__tests__/helpers/dispatchCtx.js';
import { createOwlatJob, createTestConfig } from '../../__tests__/helpers/fixtures.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** Count a message the org has not sent before. */
let nextMessage = 0;
const countNew = (redis: InstanceType<typeof Redis>, orgId: string) =>
	checkAndIncrement(redis, orgId, `msg-${nextMessage++}`);

describe('orgLimits', () => {
	let redis: InstanceType<typeof Redis>;

	beforeEach(() => {
		redis = new Redis();
		// Reset defaults
		setDefaults(50_000, 5_000);
	});

	describe('checkAndIncrement', () => {
		it('allows when under limits and returns allowed:true', async () => {
			const result = await countNew(redis, 'org-1');
			expect(result.allowed).toBe(true);
			expect(result.dailySent).toBe(1);
			expect(result.hourlySent).toBe(1);
		});

		it('blocks when daily limit reached', async () => {
			setDefaults(3, 5_000);

			for (let i = 0; i < 3; i++) {
				await countNew(redis, 'org-daily');
			}

			const result = await countNew(redis, 'org-daily');
			expect(result.allowed).toBe(false);
			expect(result.retryAfter).toBeGreaterThan(0);
		});

		it('blocks when hourly limit reached', async () => {
			setDefaults(50_000, 2);

			await countNew(redis, 'org-hourly');
			await countNew(redis, 'org-hourly');

			const result = await countNew(redis, 'org-hourly');
			expect(result.allowed).toBe(false);
			expect(result.retryAfter).toBeGreaterThan(0);
		});

		it('increments counters on each allowed call', async () => {
			await countNew(redis, 'org-inc');
			const result = await countNew(redis, 'org-inc');
			expect(result.allowed).toBe(true);
			expect(result.dailySent).toBe(2);
			expect(result.hourlySent).toBe(2);
		});

		it('uses custom limits set via setOrgLimits', async () => {
			await setOrgLimits(redis, 'org-custom', 2, 1);

			const first = await countNew(redis, 'org-custom');
			expect(first.allowed).toBe(true);

			const second = await countNew(redis, 'org-custom');
			expect(second.allowed).toBe(false);
		});
	});

	describe('setOrgLimits', () => {
		it('stores custom limits in Redis', async () => {
			await setOrgLimits(redis, 'org-store', 1000, 100);

			const dailyLimit = await redis.hget('mta:org-config:org-store', 'dailyLimit');
			const hourlyLimit = await redis.hget('mta:org-config:org-store', 'hourlyLimit');
			expect(dailyLimit).toBe('1000');
			expect(hourlyLimit).toBe('100');
		});
	});

	describe('getOrgUsage', () => {
		it('returns counts and limits', async () => {
			await countNew(redis, 'org-usage');
			await countNew(redis, 'org-usage');

			const usage = await getOrgUsage(redis, 'org-usage');
			expect(usage.dailySent).toBe(2);
			expect(usage.hourlySent).toBe(2);
			expect(usage.limits.dailyLimit).toBe(50_000);
			expect(usage.limits.hourlyLimit).toBe(5_000);
		});
	});

	// ────────────────────────────────────────────────────────────────────
	// PR-73 regression lock: per-org daily/hourly send caps.
	// Locks the EXACT enforcement at the cap, the retryAfter pointing at the
	// next UTC window boundary (next hour / next midnight), and that
	// concurrent racing cannot overshoot the cap.
	// ────────────────────────────────────────────────────────────────────
	describe('PR-73: exact cap enforcement and window-boundary retryAfter', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			// 2026-03-22T12:30:00Z — mid-hour, mid-day, so both boundaries are
			// in the future by a known amount.
			vi.setSystemTime(new Date('2026-03-22T12:30:00.000Z'));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('admits EXACTLY the hourly cap then denies', async () => {
			setDefaults(50_000, 5);

			let allowed = 0;
			for (let i = 0; i < 10; i++) {
				if ((await countNew(redis, 'org-h')).allowed) allowed++;
			}

			expect(allowed).toBe(5);
		});

		it('admits EXACTLY the daily cap then denies (daily gate fires before hourly)', async () => {
			setDefaults(3, 5_000);

			let allowed = 0;
			for (let i = 0; i < 8; i++) {
				if ((await countNew(redis, 'org-d')).allowed) allowed++;
			}

			expect(allowed).toBe(3);
		});

		it('hourly retryAfter points at the next UTC hour boundary', async () => {
			setDefaults(50_000, 1);

			await countNew(redis, 'org-hr'); // hits the cap of 1
			const denied = await countNew(redis, 'org-hr');

			expect(denied.allowed).toBe(false);
			// From 12:30:00 to 13:00:00 = 30 minutes.
			expect(denied.retryAfter).toBe(30 * 60 * 1000);
		});

		it('daily retryAfter points at the next UTC midnight', async () => {
			setDefaults(1, 5_000);

			await countNew(redis, 'org-dr'); // hits the daily cap of 1
			const denied = await countNew(redis, 'org-dr');

			expect(denied.allowed).toBe(false);
			// From 12:30:00 to the next midnight (00:00:00 the following day) =
			// 11h30m.
			expect(denied.retryAfter).toBe((11 * 60 + 30) * 60 * 1000);
		});

		it('reports the limits alongside a denial for observability', async () => {
			setDefaults(50_000, 2);
			await countNew(redis, 'org-obs');
			await countNew(redis, 'org-obs');
			const denied = await countNew(redis, 'org-obs');

			expect(denied.allowed).toBe(false);
			expect(denied.hourlyLimit).toBe(2);
			expect(denied.dailyLimit).toBe(50_000);
		});
	});

	describe('PR-73: concurrent racing cannot overshoot the cap', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-22T12:30:00.000Z'));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('a parallel burst is admitted exactly up to the cap', async () => {
			const cap = 10;
			setDefaults(50_000, cap);

			const results = await Promise.all(
				Array.from({ length: 40 }, () => countNew(redis, 'org-race'))
			);

			expect(results.filter((r) => r.allowed)).toHaveLength(cap);
			expect((await getOrgUsage(redis, 'org-race')).hourlySent).toBe(cap);
		});

		it('after a burst, the next SEQUENTIAL call past the cap is denied', async () => {
			const cap = 10;
			setDefaults(50_000, cap);

			// Drain the cap sequentially so the counter is at/above the cap.
			for (let i = 0; i < cap; i++) await countNew(redis, 'org-seq');

			const denied = await countNew(redis, 'org-seq');
			expect(denied.allowed).toBe(false);
			expect(denied.retryAfter).toBeGreaterThan(0);
		});
	});

	describe('one message counts once per window', () => {
		const org = 'org-once';
		const usage = () => getOrgUsage(redis, org);

		beforeEach(async () => {
			await redis.flushall();
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-22T12:30:00.000Z'));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('counts repeated and concurrent attempts in the same hour once', async () => {
			await Promise.all(Array.from({ length: 5 }, () => checkAndIncrement(redis, org, 'msg')));
			await checkAndIncrement(redis, org, 'msg');
			expect(await usage()).toMatchObject({ dailySent: 1, hourlySent: 1 });
		});

		it('lets an already counted message retry after the org reached its limit', async () => {
			setDefaults(1, 1);
			await checkAndIncrement(redis, org, 'msg');
			expect((await check(redis, org, 'msg')).allowed).toBe(true);
			expect((await checkAndIncrement(redis, org, 'msg')).allowed).toBe(true);
			expect((await check(redis, org, 'other')).allowed).toBe(false);
		});

		it('counts a retry in a later hour for that hour but not again for the day', async () => {
			setDefaults(1, 5_000);
			await checkAndIncrement(redis, org, 'msg');
			vi.setSystemTime(new Date('2026-03-22T13:00:00.000Z'));
			expect((await checkAndIncrement(redis, org, 'msg')).allowed).toBe(true);
			expect(await usage()).toMatchObject({ dailySent: 1, hourlySent: 1 });
		});

		it('counts a retry on the next day for that day', async () => {
			await checkAndIncrement(redis, org, 'msg');
			vi.setSystemTime(new Date('2026-03-23T12:30:00.000Z'));
			await checkAndIncrement(redis, org, 'msg');
			expect(await usage()).toMatchObject({ dailySent: 1, hourlySent: 1 });
		});

		it('checks without counting or writing', async () => {
			expect((await check(redis, org, 'msg')).allowed).toBe(true);
			expect(await redis.keys('*')).toEqual([]);
		});

		it('leaves one key per counted message and drops it at the end of the day', async () => {
			await checkAndIncrement(redis, org, 'msg');
			await checkAndIncrement(redis, org, 'msg');
			const keys = await redis.keys('mta:org-limit:counted:*');
			expect(keys).toHaveLength(1);
			expect(await redis.pttl(keys[0]!)).toBe((11 * 60 + 30) * 60 * 1000);
		});

		it('refused messages leave no key behind', async () => {
			setDefaults(0, 0);
			await checkAndIncrement(redis, org, 'msg');
			expect(await redis.keys('*')).toEqual([]);
		});
	});

	describe('through the dispatch pipeline', () => {
		const ip = '10.0.0.1';
		const throttleKey = throttleStateKey(ip, 'example.com');

		beforeEach(async () => {
			await redis.flushall();
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-22T12:30:00.000Z'));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		const attempt = (messageId: string) =>
			runPipeline(
				{ redis, config: createTestConfig() },
				mainPipeline,
				makeDispatchCtx({
					job: createOwlatJob({
						messageId,
						organizationId: 'org-pipe',
						routingLease: {
							token: 'lease-1',
							destinationProvider: 'other',
							probe: false,
							globalBreakerGeneration: 0,
							providerBreakerGeneration: 0,
							globalProbe: false,
							ip,
							eligibilityGeneration: 1,
						},
					}),
				})
			);

		const holdDomain = () => redis.hset(throttleKey, 'currentRate', '0');
		const releaseDomain = () => redis.del(throttleKey);

		it('spends none of the limit on mail that a later phase keeps waiting', async () => {
			setDefaults(50_000, 2);
			await holdDomain();

			for (const messageId of ['waiting-1', 'waiting-2', 'waiting-1', 'waiting-2']) {
				expect(await attempt(messageId)).toMatchObject({ kind: 'defer', phase: 'acquire_slot' });
			}
			expect(await getOrgUsage(redis, 'org-pipe')).toMatchObject({ dailySent: 0, hourlySent: 0 });

			await releaseDomain();
			expect((await attempt('waiting-1')).kind).toBe('continue');
			expect((await attempt('waiting-2')).kind).toBe('continue');
			expect(await getOrgUsage(redis, 'org-pipe')).toMatchObject({ dailySent: 2, hourlySent: 2 });
		});
	});
});
