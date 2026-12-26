import { describe, expect, it } from 'vitest';
import { normalizeIpReputationPayload } from '../ipReputation';

const baseIp = {
	ip: '203.0.113.1',
	sent: 10,
	bounced: 0,
	deferred: 0,
	warmingPhase: 'ramp',
	warmingDay: 1,
	pool: 'campaign',
	active: true,
	dnsbl: 'degraded',
};

describe('IP readiness DNSBL detail', () => {
	it('carries only canonical list ids into the operator DTO', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, dnsblListings: ['barracuda', 'abusix'] }],
			})?.ips[0]
		).toMatchObject({ dnsbl: 'degraded', dnsblListings: ['barracuda', 'abusix'] });
	});

	it('carries why an address is unmeasured, and drops a reason it does not know', () => {
		const normalize = (dnsblUnknownReason: unknown) =>
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, dnsbl: 'unknown', dnsblUnknownReason }],
			})?.ips[0];

		expect(normalize('resolver_refused')).toMatchObject({
			dnsbl: 'unknown',
			dnsblUnknownReason: 'resolver_refused',
		});
		// A newer MTA's reason must not reject the whole snapshot.
		const future = normalize('some_future_reason');
		expect(future).toMatchObject({ dnsbl: 'unknown' });
		expect(future).not.toHaveProperty('dnsblUnknownReason');
	});

	it('keeps the narrowed providers it can read, and the snapshot in any case', () => {
		const normalize = (narrowedProviders: unknown) =>
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, narrowedProviders }],
			})?.ips[0];
		const microsoft = { provider: 'microsoft', capMultiplier: 0.5 };
		expect(
			normalize([
				microsoft,
				{ provider: 'some-future-provider', capMultiplier: 0.5 },
				{ provider: 'gmail', capMultiplier: 0 },
				{ provider: 'yahoo', capMultiplier: 1 },
				null,
			])
		).toMatchObject({ narrowedProviders: [microsoft] });
		expect(normalize('all')).toBeDefined();
		expect(normalize([])).not.toHaveProperty('narrowedProviders');
	});

	it('keeps the campaign mail of the day it can read, and the snapshot in any case', () => {
		const normalize = (bulkSent: unknown) =>
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, bulkSent }],
			})?.ips[0];
		expect(normalize(12)).toMatchObject({ bulkSentToday: 12 });
		for (const unreadable of [undefined, -1, Number.NaN, Infinity, '12']) {
			expect(normalize(unreadable)).toBeDefined();
			expect(normalize(unreadable)).not.toHaveProperty('bulkSentToday');
		}
	});

	it('rejects unknown provider names instead of generating an unsafe docs link', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, dnsblListings: ['mystery-list'] }],
			})
		).toBeNull();
	});

	it('carries the egress-address block reason', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, active: false, blockReasons: ['egress-address'] }],
			})?.ips[0]
		).toMatchObject({ active: false, blockReasons: ['egress-address'] });
	});

	it('drops a block reason it does not know and keeps the address held', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [{ ...baseIp, active: true, blockReasons: ['spf', 'reason-from-a-newer-mta'] }],
			})?.ips[0]
		).toMatchObject({ active: false, blockReasons: ['spf'] });
	});

	it('carries the IPv6 prerequisite blocks and exact return-path SPF verdict', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [
					{
						...baseIp,
						ip: '2001:db8::10',
						active: false,
						blockReasons: ['ipv4-identity', 'spf'],
						ipv6Spf: {
							domain: 'bounces.example.com',
							verdict: 'fail',
							reason: 'missing-ip6-mechanism',
							checkedAt: 123,
						},
					},
				],
			})?.ips[0]
		).toMatchObject({
			blockReasons: ['ipv4-identity', 'spf'],
			ipv6Spf: {
				domain: 'bounces.example.com',
				verdict: 'fail',
				reason: 'missing-ip6-mechanism',
				checkedAt: 123,
			},
		});
	});

	it('rejects malformed IPv6 SPF state instead of presenting it as ready', () => {
		expect(
			normalizeIpReputationPayload({
				date: '2026-07-21',
				ips: [
					{
						...baseIp,
						ipv6Spf: {
							domain: 'bounces.example.com',
							verdict: 'almost',
							checkedAt: 123,
						},
					},
				],
			})
		).toBeNull();
	});
});
