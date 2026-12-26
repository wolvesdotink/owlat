import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';
import {
	shouldDefer,
	recordResponse,
	getDomainHealth,
	smtpResponseStateKey,
} from '../smtpResponse.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('smtpResponse', () => {
	let redis: InstanceType<typeof Redis>;

	beforeEach(async () => {
		redis = new Redis();
		await redis.flushall();
	});

	describe('recordResponse', () => {
		it('stores 5xx counters', async () => {
			await recordResponse(redis, 'example.com', 550);

			const total5xx = await redis.hget(smtpResponseStateKey('example.com'), 'total5xx');
			expect(total5xx).toBe('1');
		});
	});

	// ────────────────────────────────────────────────────────────────────
	// PR-73 regression lock: SMTP-response pattern deferral.
	// Locks the blocking pattern (>70% 5xx AND >=10 responses → 5-min defer)
	// and the degraded pattern (>50% 4xx AND the last 5 all 4xx → 2-min
	// defer). The 5xx/4xx split mirrors RFC 5321 §4.5.3.1 (permanent vs
	// transient negative completion) — a wall of 5xx means stop, a run of
	// 4xx means back off and retry later.
	// ────────────────────────────────────────────────────────────────────
	describe('PR-73: blocking pattern (>0.7 5xx ratio, >=10 responses)', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-22T12:00:00.000Z'));
		});
		afterEach(() => vi.useRealTimers());

		it('does NOT block on a high 5xx ratio with fewer than 10 5xx responses', async () => {
			// 9 × 5xx interleaved with enough 2xx to stay under the min-responses
			// gate for 5xx (BLOCKING_MIN_RESPONSES = 10). Even at a high ratio,
			// 9 < 10 must not trip blocking.
			for (let i = 0; i < 9; i++) {
				await recordResponse(redis, 'few5xx.com', 550);
			}
			const health = await redis.hget(smtpResponseStateKey('few5xx.com'), 'healthStatus');
			expect(health).not.toBe('blocking');
			expect(await shouldDefer(redis, 'few5xx.com')).toBe(0);
		});

		it('blocks at >70% 5xx with >=10 5xx and defers ~5 minutes', async () => {
			// 12 × 5xx + 2 × 2xx → 12/14 = 85.7% 5xx, and count5xx (12) >= 10.
			for (let i = 0; i < 2; i++) await recordResponse(redis, 'block5xx.com', 250);
			for (let i = 0; i < 12; i++) await recordResponse(redis, 'block5xx.com', 550);

			const health = await redis.hget(smtpResponseStateKey('block5xx.com'), 'healthStatus');
			expect(health).toBe('blocking');

			// Blocking defer window is 5 minutes; with frozen time the remaining
			// deferral equals the full window.
			expect(await shouldDefer(redis, 'block5xx.com')).toBe(300_000);
		});
	});

	describe('PR-73: degraded pattern (>0.5 4xx ratio AND last 5 all 4xx)', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-22T12:00:00.000Z'));
		});
		afterEach(() => vi.useRealTimers());

		it('degrades at >50% 4xx with the last 5 all 4xx and defers ~2 minutes', async () => {
			// 2 × 2xx then 5 × 4xx → 5/7 = 71% 4xx, and the most-recent 5 are 4xx.
			await recordResponse(redis, 'deg.com', 250);
			await recordResponse(redis, 'deg.com', 250);
			for (let i = 0; i < 5; i++) await recordResponse(redis, 'deg.com', 421);

			const health = await redis.hget(smtpResponseStateKey('deg.com'), 'healthStatus');
			expect(health).toBe('degraded');

			// Degraded defer window is 2 minutes.
			expect(await shouldDefer(redis, 'deg.com')).toBe(120_000);
		});

		it('does NOT degrade when the 4xx ratio is high but the last 5 are not all 4xx', async () => {
			// A high 4xx ratio (>50%) where the MOST RECENT 5 responses are NOT
			// all 4xx must NOT classify as degraded. We interleave a 2xx into the
			// last-5 window: 1 × 2xx, 4 × 4xx, then 1 × 2xx as the most recent.
			// ratio4xx = 4/6 = 67% (> 50%) but the last 5 contain a 2xx, so the
			// last-5-all-4xx guard keeps the domain healthy — and because the
			// degraded branch is never taken, no deferral is ever written.
			await recordResponse(redis, 'recover.com', 250);
			for (let i = 0; i < 4; i++) await recordResponse(redis, 'recover.com', 421);
			await recordResponse(redis, 'recover.com', 250); // most recent → breaks the last-5-all-4xx run

			const health = await redis.hget(smtpResponseStateKey('recover.com'), 'healthStatus');
			expect(health).not.toBe('degraded');
			// No degraded transition ever occurred, so no defer window was set.
			expect(await shouldDefer(redis, 'recover.com')).toBe(0);
		});
	});

	describe('corrupt response history', () => {
		it.each<[string, unknown]>([
			['a string code', { code: '550' }],
			['a missing code', { enhancedCode: '5.7.1' }],
			['null', null],
			['an array', [550]],
		])('never counts an entry with %s towards blocking or degraded', async (_label, entry) => {
			await recordResponse(redis, 'corrupt.example', 250);
			const [codesKey] = (await redis.keys('*:codes')) as string[];
			for (let i = 0; i < 11; i++) await redis.lpush(codesKey!, JSON.stringify(entry));
			await recordResponse(redis, 'corrupt.example', 421);

			expect(await redis.hget(smtpResponseStateKey('corrupt.example'), 'healthStatus')).toBe(
				'healthy'
			);
			expect(await shouldDefer(redis, 'corrupt.example')).toBe(0);
		});
	});

	describe('getDomainHealth', () => {
		it('returns null for unknown domain', async () => {
			const result = await getDomainHealth(redis, 'unknown.com');
			expect(result).toBeNull();
		});

		it('returns correct counters', async () => {
			await recordResponse(redis, 'test.com', 250);
			await recordResponse(redis, 'test.com', 250);
			await recordResponse(redis, 'test.com', 421);

			const result = await getDomainHealth(redis, 'test.com');
			expect(result).not.toBeNull();
			expect(result!.total2xx).toBe(2);
			expect(result!.total4xx).toBe(1);
			expect(result!.totalSent).toBe(3);
		});
	});
});
