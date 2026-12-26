import { describe, expect, it, vi } from 'vitest';
import { PRIORITY_BANDS, mapToPriority, priorityToOrderMs } from '../engagementPriority.js';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('mapToPriority', () => {
	it.each([
		[100, PRIORITY_BANDS.HIGH],
		[80, PRIORITY_BANDS.HIGH],
		[79, PRIORITY_BANDS.MEDIUM],
		[50, PRIORITY_BANDS.MEDIUM],
		[49, PRIORITY_BANDS.LOW],
		[20, PRIORITY_BANDS.LOW],
		[19, PRIORITY_BANDS.COLD],
		[0, PRIORITY_BANDS.COLD],
	])('score %d → priority %d', (score, expected) => {
		expect(mapToPriority(score)).toBe(expected);
	});

	it('returns DEFAULT (3) for undefined', () => {
		expect(mapToPriority(undefined)).toBe(PRIORITY_BANDS.DEFAULT);
	});
});

describe('priorityToOrderMs', () => {
	it.each([PRIORITY_BANDS.HIGH, PRIORITY_BANDS.MEDIUM, PRIORITY_BANDS.LOW])(
		'preserves priority %d as a far-past order value',
		(priority) => {
			expect(priorityToOrderMs(priority)).toBe(priority);
		}
	);

	it('uses the current time for cold recipients', () => {
		vi.spyOn(Date, 'now').mockReturnValue(42_000);
		expect(priorityToOrderMs(PRIORITY_BANDS.COLD)).toBe(42_000);
	});
});
