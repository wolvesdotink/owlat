import { describe, expect, it } from 'vitest';
import { decideCampaignPause } from '../pauseGuard';

const stats = (statsSent: number, statsComplained: number, statsAddressRefused = 0) => ({
	statsSent,
	statsComplained,
	statsAddressRefused,
});

describe('decideCampaignPause', () => {
	it.each([
		['four complaints, whatever the rate', stats(100, 4)],
		['five complaints below the minimum sample', stats(99, 5)],
		['complaints at the line, not over it', stats(2000, 6)],
		['nine refused addresses, whatever the rate', stats(100, 0, 9)],
		['refused addresses at the line, not over it', stats(1000, 0, 50)],
	])('goes on with %s', (_case, input) => {
		expect(decideCampaignPause(input, undefined)).toBeNull();
	});

	it('pauses over either line, with the numbers it did so on', () => {
		expect(decideCampaignPause(stats(1600, 5), undefined)).toEqual({
			reason: 'complaints',
			sent: 1600,
			count: 5,
		});
		expect(decideCampaignPause(stats(199, 0, 10), undefined)).toEqual({
			reason: 'address_refusals',
			sent: 199,
			count: 10,
		});
	});

	it('judges a resumed campaign on what came after the resume', () => {
		const resume = { resumedAt: 1, sent: 1000, complained: 30, refused: 200 };
		expect(decideCampaignPause(stats(1099, 40, 230), resume)).toBeNull();
		expect(decideCampaignPause(stats(1200, 34, 209), resume)).toBeNull();
		expect(decideCampaignPause(stats(1200, 35, 200), resume)).toEqual({
			reason: 'complaints',
			sent: 200,
			count: 5,
		});
	});
});
