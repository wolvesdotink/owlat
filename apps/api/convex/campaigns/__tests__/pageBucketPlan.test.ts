/**
 * Planning a page of a campaign that goes out at a local time. A page has
 * hundreds of recipients in a few zones, so the zone arithmetic must follow the
 * number of zones.
 */
import { describe, expect, it, vi } from 'vitest';
import { planBucket } from '../pageBucketPlan';

const NOW = Date.UTC(2026, 11, 23, 12);
const ZONES = ['Europe/Berlin', 'America/New_York', 'Mars/Olympus', undefined];

function plan(size: number) {
	const recipients = Array.from({ length: size }, (_, i) => ({
		_id: `c${i}`,
		email: `c${i}@example.com`,
		timezone: ZONES[i % ZONES.length],
	}));
	return planBucket({
		recipients,
		abVariant: undefined,
		subject: 'Hello',
		htmlContent: '<p>Hi</p>',
		now: NOW,
		useTimezone: true,
		scheduledHour: 9,
		scheduledMinute: 0,
		defaultTimezone: 'Asia/Tokyo',
	} as unknown as Parameters<typeof planBucket>[0]);
}

/** The zone lookups a page of `size` recipients makes. */
function zoneLookups(size: number): number {
	const built = vi.spyOn(Intl, 'DateTimeFormat');
	const read = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
	try {
		plan(size);
		return built.mock.calls.length + read.mock.calls.length;
	} finally {
		built.mockRestore();
		read.mockRestore();
	}
}

describe('planBucket for a local send time', () => {
	it('works out each zone once, however many recipients share it', () => {
		plan(ZONES.length);
		expect(zoneLookups(400)).toBe(zoneLookups(ZONES.length));
	});

	it('sends every recipient at nine in their zone, or in the default one', () => {
		const text = JSON.stringify(plan(8));
		// Berlin and New York 09:00, and Tokyo 09:00 for the unknown and the missing zone.
		expect(text).toContain(String(Date.UTC(2026, 11, 24, 8)));
		expect(text).toContain(String(Date.UTC(2026, 11, 23, 14)));
		expect(text).toContain(String(Date.UTC(2026, 11, 24, 0)));
	});
});
