import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isIntakeFull, QUEUE_LIMITS } from '../intakeLimit.js';

describe('isIntakeFull', () => {
	// The depth is kept per queue, so each test has its own.
	let queue: { getWaitingCount: ReturnType<typeof vi.fn<() => Promise<number>>> };
	beforeEach(() => {
		vi.useFakeTimers();
		queue = { getWaitingCount: vi.fn(async () => 0) };
	});
	afterEach(() => vi.useRealTimers());

	it('counts once for a burst of sends, and again a second later', async () => {
		await Promise.all(Array.from({ length: 100 }, () => isIntakeFull(queue, 'bulk')));
		expect(queue.getWaitingCount).toHaveBeenCalledTimes(1);

		queue.getWaitingCount.mockResolvedValue(QUEUE_LIMITS.bulk + 1);
		expect(await isIntakeFull(queue, 'bulk')).toBe(false);
		vi.advanceTimersByTime(1_000);
		expect(await isIntakeFull(queue, 'bulk')).toBe(true);
		expect(await isIntakeFull(queue, 'personal')).toBe(false);
		expect(queue.getWaitingCount).toHaveBeenCalledTimes(2);
	});

	it('takes the message when the count fails, and counts again for the next', async () => {
		queue.getWaitingCount.mockRejectedValueOnce(new Error('redis busy'));
		expect(await isIntakeFull(queue, 'bulk')).toBe(false);
		queue.getWaitingCount.mockResolvedValue(QUEUE_LIMITS.bulk + 1);
		expect(await isIntakeFull(queue, 'bulk')).toBe(true);
	});
});
