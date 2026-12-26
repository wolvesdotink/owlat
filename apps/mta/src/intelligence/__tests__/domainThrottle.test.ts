import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Redis from 'ioredis-mock';
import type RealRedis from 'ioredis';
import {
	acquireSlot,
	recordSuccess,
	recordDefer,
	recordReject,
	getThrottleState,
	throttleStateKey,
	throttleWindowKey,
} from '../domainThrottle.js';
import { setProfile } from '../../config/ispProfiles.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('domainThrottle', () => {
	let redis: RealRedis;
	const ip = '10.0.0.1';

	beforeEach(() => {
		redis = new Redis() as unknown as RealRedis;
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-22T12:00:00Z'));
	});

	afterEach(async () => {
		vi.useRealTimers();
		await redis.flushall();
	});

	describe('acquireSlot', () => {
		it('initializes rate from ISP profile default (gmail=100)', async () => {
			await acquireSlot(redis, ip, 'gmail.com');

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state).not.toBeNull();
			expect(state!.currentRate).toBe(100);
			expect(state!.status).toBe('healthy');
		});

		it('auto-recovers from blocking after 5 minutes', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			const fiveMinAgo = Date.now() - 301_000;
			await redis.hset(
				hashKey,
				'currentRate',
				'100',
				'status',
				'blocking',
				'lastDeferAt',
				String(fiveMinAgo)
			);

			const result = await acquireSlot(redis, ip, 'gmail.com');
			expect(result).toBe(true);

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('degraded');
		});
	});

	describe('recordSuccess', () => {
		it('increases rate after 20 consecutive successes', async () => {
			await acquireSlot(redis, ip, 'gmail.com');
			const initialState = await getThrottleState(redis, ip, 'gmail.com');
			const initialRate = initialState!.currentRate;

			for (let i = 0; i < 20; i++) {
				await recordSuccess(redis, ip, 'gmail.com');
			}

			const state = await getThrottleState(redis, ip, 'gmail.com');
			// gmail recoveryFactor is 1.1
			expect(state!.currentRate).toBe(initialRate * 1.1);
			expect(state!.consecutiveSuccess).toBe(0); // reset after recovery
		});
	});

	describe('recordReject', () => {
		it('resets consecutiveSuccess to 0', async () => {
			await acquireSlot(redis, ip, 'gmail.com');
			// Build up some consecutive successes
			await recordSuccess(redis, ip, 'gmail.com');
			await recordSuccess(redis, ip, 'gmail.com');

			const before = await getThrottleState(redis, ip, 'gmail.com');
			expect(before!.consecutiveSuccess).toBe(2);

			await recordReject(redis, ip, 'gmail.com');

			const after = await getThrottleState(redis, ip, 'gmail.com');
			expect(after!.consecutiveSuccess).toBe(0);
		});
	});

	describe('acquireSlot atomicity', () => {
		it('uses default profile rate for unknown domains', async () => {
			// __default__ profile has defaultRate: 30
			await acquireSlot(redis, ip, 'somerandomisp.org');

			const state = await getThrottleState(redis, ip, 'somerandomisp.org');
			expect(state).not.toBeNull();
			expect(state!.currentRate).toBe(30);
		});

		it('acquireSlot still initializes correctly via Lua script', async () => {
			const result = await acquireSlot(redis, ip, 'yahoo.com');
			expect(result).toBe(true);

			const state = await getThrottleState(redis, ip, 'yahoo.com');
			expect(state).not.toBeNull();
			// yahoo profile: defaultRate=50
			expect(state!.currentRate).toBe(50);
			expect(state!.status).toBe('healthy');
		});
	});

	describe('runtime Redis-backed ISP profiles', () => {
		it('honors a runtime profile override on the throttle hot path (defaultRate=1)', async () => {
			// Operator lowers gmail.com's rate during a deliverability incident.
			// Before the fix domainThrottle read the static compiled profile
			// (defaultRate=100) and this override had ZERO effect — ~100 slots
			// per window would be granted.
			await setProfile(redis, 'gmail', { defaultRate: 1, ceiling: 1, floor: 1 });

			// First acquisition within the 60s window succeeds and seeds the
			// adaptive rate from the runtime defaultRate.
			const first = await acquireSlot(redis, ip, 'gmail.com');
			expect(first).toBe(true);

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.currentRate).toBe(1);

			// Every subsequent acquisition within the same window must be denied
			// (rate of 1/min). Loop to prove it is not just an off-by-one.
			for (let i = 0; i < 10; i++) {
				const result = await acquireSlot(redis, ip, 'gmail.com');
				expect(result).toBe(false);
			}
		});

		it('uses the runtime ceiling when recovering rate', async () => {
			// Lower gmail's ceiling to 12 at runtime; recovery must respect it.
			await setProfile(redis, 'gmail', { defaultRate: 5, ceiling: 12, floor: 1 });

			const hashKey = throttleStateKey(ip, 'gmail.com');
			// Sit just below the runtime ceiling so one recovery step would
			// overshoot the static ceiling (300) but must be capped at 12.
			await redis.hset(
				hashKey,
				'currentRate',
				'11',
				'status',
				'healthy',
				'consecutiveSuccess',
				'0'
			);

			for (let i = 0; i < 20; i++) {
				await recordSuccess(redis, ip, 'gmail.com');
			}

			const state = await getThrottleState(redis, ip, 'gmail.com');
			// 11 * 1.1 = 12.1, capped at the runtime ceiling of 12.
			expect(state!.currentRate).toBe(12);
		});

		it('uses the runtime floor when backing off rate', async () => {
			// Raise gmail's floor to 10 at runtime; backoff must respect it.
			await setProfile(redis, 'gmail', { defaultRate: 20, ceiling: 50, floor: 10 });

			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(hashKey, 'currentRate', '14', 'status', 'healthy');

			await recordDefer(redis, ip, 'gmail.com');

			const state = await getThrottleState(redis, ip, 'gmail.com');
			// 14 * 0.5 = 7, but the runtime floor is 10.
			expect(state!.currentRate).toBe(10);
		});
	});

	// ──────────────────────────────────────────────────────────────────────
	// PR-73 regression lock: deliverability-engine throttling invariants.
	// Locks the EXACT acquireSlot cap, race-free concurrency, the defer→floor→
	// blocking backoff path, the 1h auto-recover, and the success ramp to the
	// ISP ceiling. These mirror how ISPs (Gmail/Yahoo, 2024 sender rules)
	// evaluate per-source-IP cadence; RFC 5321 §4.5.3.1/§4.5.4 govern the 4xx
	// defer-and-retry contract these controls implement.
	// ──────────────────────────────────────────────────────────────────────
	// Keep the number of acquisitions small here and below: each one runs the whole
	// Lua script in the Redis mock, and a hundred of them outlast the test timeout
	// on a busy machine.
	describe('PR-73: acquireSlot exact cap', () => {
		it('grants exactly currentRate slots per window, then denies', async () => {
			// Not Gmail's floor of 5, which must not cap an address without a hold.
			const currentRate = 7;
			await redis.hset(
				throttleStateKey(ip, 'gmail.com'),
				'currentRate',
				String(currentRate),
				'status',
				'healthy'
			);

			const answers: boolean[] = [];
			for (let i = 0; i < currentRate + 2; i++) {
				answers.push(await acquireSlot(redis, ip, 'gmail.com'));
			}

			expect(answers).toEqual([true, true, true, true, true, true, true, false, false]);
		});
	});

	describe('PR-73: acquireSlot is race-free under parallel load', () => {
		it('parallel acquireSlot calls grant EXACTLY currentRate (no overshoot)', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			const currentRate = 6;
			const calls = 15;
			await redis.hset(hashKey, 'currentRate', String(currentRate), 'status', 'healthy');

			// Fire concurrent acquisitions for the same IP+domain. The Lua
			// check-and-increment must admit EXACTLY currentRate — never more
			// (that would breach the cap) and never fewer (that would waste
			// capacity). This is the property the atomic script exists for.
			const results = await Promise.all(
				Array.from({ length: calls }, () => acquireSlot(redis, ip, 'gmail.com'))
			);

			const granted = results.filter((r) => r === true).length;
			const denied = results.filter((r) => r === false).length;
			expect(granted).toBe(currentRate);
			expect(denied).toBe(calls - currentRate);
		});

		it('the window count never exceeds the rate after a concurrent burst', async () => {
			const hashKey = throttleStateKey(ip, 'outlook.com');
			await redis.hset(hashKey, 'currentRate', '5', 'status', 'healthy');

			await Promise.all(Array.from({ length: 15 }, () => acquireSlot(redis, ip, 'outlook.com')));

			// The sorted-set window holds at most `currentRate` admitted entries.
			const windowKey = throttleWindowKey(ip, 'outlook.com');
			const windowCount = await redis.zcard(windowKey);
			expect(windowCount).toBe(5);
		});
	});

	describe('PR-73: recordDefer backoff path → floor → blocking', () => {
		it('three defers within 5 minutes ratchet down toward floor and mark blocking', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(hashKey, 'currentRate', '100', 'status', 'healthy');

			// Defer #1: degraded, 100 * 0.5 = 50
			await recordDefer(redis, ip, 'gmail.com');
			let state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('degraded');
			expect(state!.currentRate).toBe(50);

			// Defer #2 (within window): still degraded, 50 * 0.5 = 25
			vi.advanceTimersByTime(60_000);
			await recordDefer(redis, ip, 'gmail.com');
			state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('degraded');
			expect(state!.currentRate).toBe(25);

			// Defer #3 (within window): 3rd rapid defer → blocking, 25 * 0.5 = 12.5
			vi.advanceTimersByTime(60_000);
			await recordDefer(redis, ip, 'gmail.com');
			state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('blocking');
			expect(state!.currentRate).toBe(12.5);
		});

		it('a defer after >5min resets the rapid-defer counter (no premature blocking)', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(hashKey, 'currentRate', '100', 'status', 'healthy');

			await recordDefer(redis, ip, 'gmail.com'); // recentDefers = 1
			vi.advanceTimersByTime(60_000);
			await recordDefer(redis, ip, 'gmail.com'); // recentDefers = 2

			// Gap longer than the 5-minute window resets the counter to 1.
			vi.advanceTimersByTime(301_000);
			await recordDefer(redis, ip, 'gmail.com');

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('degraded'); // NOT blocking — counter reset
		});

		it('repeated defers clamp the rate at the floor and never below', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(hashKey, 'currentRate', '100', 'status', 'healthy');

			// Hammer many defers; gmail floor = 5.
			for (let i = 0; i < 12; i++) {
				await recordDefer(redis, ip, 'gmail.com');
				vi.advanceTimersByTime(10_000);
			}

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.currentRate).toBe(5);
		});
	});

	describe('PR-73: blocking auto-recovery', () => {
		it('stays blocked within 5 minutes of the last defer', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(
				hashKey,
				'currentRate',
				'50',
				'status',
				'blocking',
				'lastDeferAt',
				String(Date.now() - 60_000) // 1 min ago
			);

			expect(await acquireSlot(redis, ip, 'gmail.com')).toBe(false);
			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('blocking');
		});

		it('auto-recovers to healthy after 1 hour of inactivity', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(
				hashKey,
				'currentRate',
				'50',
				'status',
				'blocking',
				'lastDeferAt',
				String(Date.now() - 3_600_001), // just over 1h ago
				'recentDefers',
				'3',
				'consecutiveSuccess',
				'0'
			);

			// First acquire after 1h flips blocking → healthy and is admitted.
			expect(await acquireSlot(redis, ip, 'gmail.com')).toBe(true);

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('healthy');
			// recentDefers is cleared on the 1h recovery so a single future
			// defer cannot immediately re-trip blocking.
			const recentDefers = await redis.hget(hashKey, 'recentDefers');
			expect(recentDefers).toBe('0');
		});
	});

	describe('PR-73: recordSuccess ramps the rate to the ISP ceiling', () => {
		it('multiple recovery cycles climb toward and then clamp at the gmail ceiling (300)', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(
				hashKey,
				'currentRate',
				'100',
				'status',
				'healthy',
				'consecutiveSuccess',
				'0'
			);

			// 30 cycles of 20 consecutive successes each (recoveryFactor 1.1).
			// 100 * 1.1^n grows past the 300 ceiling and must clamp there.
			for (let cycle = 0; cycle < 30; cycle++) {
				for (let i = 0; i < 20; i++) {
					await recordSuccess(redis, ip, 'gmail.com');
				}
			}

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.currentRate).toBe(300); // gmail ceiling, never exceeded
			expect(state!.status).toBe('healthy');
		});

		it('a recovery step from blocking restores healthy status', async () => {
			const hashKey = throttleStateKey(ip, 'gmail.com');
			await redis.hset(
				hashKey,
				'currentRate',
				'20',
				'status',
				'blocking',
				'consecutiveSuccess',
				'0'
			);

			for (let i = 0; i < 20; i++) {
				await recordSuccess(redis, ip, 'gmail.com');
			}

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state!.status).toBe('healthy');
			expect(state!.currentRate).toBe(22); // 20 * 1.1
		});
	});

	describe('getThrottleState', () => {
		it('returns null for unknown pair', async () => {
			const state = await getThrottleState(redis, ip, 'unknown.com');
			expect(state).toBeNull();
		});

		it('returns correct shape after operations', async () => {
			await acquireSlot(redis, ip, 'gmail.com');
			await recordSuccess(redis, ip, 'gmail.com');

			const state = await getThrottleState(redis, ip, 'gmail.com');
			expect(state).toEqual({
				currentRate: 100,
				status: 'healthy',
				consecutiveSuccess: 1,
			});
		});
	});

	describe('a Microsoft SNDS hold on one sending IP', () => {
		// Convex writes the hold when SNDS reports the address red (see
		// providerHolds.ts); the throttle then gives that pair the provider's floor.
		const holdMicrosoft = (ips: string[]) => redis.sadd('mta:provider-hold:microsoft', ...ips);

		async function grantedOf(attempts: number, sender: string, domain: string, provider: string) {
			let granted = 0;
			for (let attempt = 0; attempt < attempts; attempt += 1) {
				if (await acquireSlot(redis, sender, domain, provider)) granted += 1;
			}
			return granted;
		}

		it('admits only the Microsoft floor per window from the held address', async () => {
			await holdMicrosoft([ip]);

			expect(await grantedOf(8, ip, 'outlook.com', 'microsoft')).toBe(5);
		});

		it('leaves other addresses and other providers at their full rate', async () => {
			await holdMicrosoft([ip]);

			expect(await grantedOf(8, '10.0.0.2', 'outlook.com', 'microsoft')).toBe(8);
			expect(await grantedOf(8, ip, 'gmail.com', 'gmail')).toBe(8);
		});

		it('sends at the full rate again once the hold is lifted', async () => {
			await holdMicrosoft([ip]);
			expect(await grantedOf(8, ip, 'outlook.com', 'microsoft')).toBe(5);

			await redis.del('mta:provider-hold:microsoft');
			vi.advanceTimersByTime(61_000);

			expect(await grantedOf(8, ip, 'outlook.com', 'microsoft')).toBe(8);
		});
	});
});
