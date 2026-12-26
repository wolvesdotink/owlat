import { describe, expect, it } from 'vitest';
import type { Doc } from '../../_generated/dataModel';
import { narrowedProviderShares } from '../../delivery/providerShares';
import { domainOf, providerRoomToday } from '../providerRoom';

type WarmingIp = Doc<'warmingState'>['ips'][number];

const ip = (dailyCap: number, narrowedProviders?: WarmingIp['narrowedProviders']) =>
	({ dailyCap, narrowedProviders }) as WarmingIp;

const wholeCap = (dailyCap: number) => dailyCap;

describe('narrowedProviderShares', () => {
	it('adds up the caps of the IPs, because mail moves to one that still has room', () => {
		const narrowed = ip(300, [{ provider: 'microsoft', capMultiplier: 0.5 }]);
		expect(narrowedProviderShares([ip(100), narrowed], wholeCap)).toEqual({ microsoft: 250 / 400 });
	});

	it('has nothing to say when no provider is narrowed, or nothing can be sent', () => {
		expect(narrowedProviderShares([ip(100), ip(300)], wholeCap)).toBeUndefined();
		expect(
			narrowedProviderShares([ip(0, [{ provider: 'gmail', capMultiplier: 0.5 }])], wholeCap)
		).toBeUndefined();
	});
});

describe('providerRoomToday', () => {
	it('takes the mail that already has a claim on the day off the provider', () => {
		const room = providerRoomToday({ gmail: 0.5, microsoft: 0.1 }, 100, { gmail: 20, yahoo: 7 });
		expect([...room]).toEqual([
			['gmail', 30],
			['microsoft', 10],
		]);
	});

	it('leaves room for one a day, and never less than nothing', () => {
		expect(providerRoomToday({ gmail: 0.05 }, 10, {}).get('gmail')).toBe(1);
		expect(providerRoomToday({ gmail: 0.05 }, 10, { gmail: 9 }).get('gmail')).toBe(0);
	});
});

it('reads the domain after the last @', () => {
	expect(domainOf('"a@b"@Example.COM')).toBe('example.com');
});
