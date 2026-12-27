import { describe, expect, it } from 'vitest';
import {
	checkPoolAddress,
	checkPoolSpf,
	type IpPoolCheckInput,
	type IpPoolDnsDeps,
} from '../ipPoolCheck';

const INPUT: IpPoolCheckInput = {
	address: '203.0.113.12',
	ehloHostname: 'mail.example.com',
	returnPathDomain: 'bounces.example.com',
	current: [{ ip: '203.0.113.10', sourceBinding: 'bound' }],
};

async function missing(): Promise<never> {
	throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
}
async function outage(): Promise<never> {
	throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
}

function deps(overrides: Partial<IpPoolDnsDeps> = {}): IpPoolDnsDeps {
	return {
		reverse: async () => ['mail.example.com.'],
		resolve4: async () => ['203.0.113.10', '203.0.113.12'],
		resolve6: missing,
		resolveTxt: async () => [['v=spf1 ip4:203.0.113.10 ', 'ip4:203.0.113.12 ~all']],
		...overrides,
	};
}

async function statuses(input: Partial<IpPoolCheckInput>, dns: Partial<IpPoolDnsDeps> = {}) {
	const result = await checkPoolAddress({ ...INPUT, ...input }, deps(dns));
	return result.ok ? Object.fromEntries(result.checks.map((c) => [c.id, c.status])) : result;
}

describe('checkPoolAddress', () => {
	it('passes an address whose records are all in place', async () => {
		expect(await statuses({})).toEqual({
			ptr: 'pass',
			forward: 'pass',
			greeting: 'pass',
			spf: 'pass',
		});
	});

	it('names the host a second address needs its own greeting for', async () => {
		const result = await checkPoolAddress(
			INPUT,
			deps({ reverse: async () => ['mail2.example.com'], resolve4: async () => ['203.0.113.12'] })
		);
		expect(result).toMatchObject({ ok: true, ptrName: 'mail2.example.com' });
		expect(result.ok && result.checks.map((c) => c.status)).toEqual([
			'pass',
			'pass',
			'fail',
			'pass',
		]);
	});

	it('leaves what depends on a missing name open instead of failing it', async () => {
		expect(await statuses({}, { reverse: missing, resolveTxt: missing })).toEqual({
			ptr: 'fail',
			forward: 'unknown',
			greeting: 'unknown',
			spf: 'fail',
		});
	});

	it('does not take an empty reverse DNS answer for a name', async () => {
		const reverse = async () => ['.'];
		expect(await statuses({ ehloHostname: undefined }, { reverse })).toMatchObject({
			ptr: 'fail',
			forward: 'unknown',
		});
	});

	it('does not call a resolver outage a missing record', async () => {
		expect(await statuses({}, { reverse: outage, resolveTxt: outage })).toEqual({
			ptr: 'unknown',
			forward: 'unknown',
			greeting: 'unknown',
			spf: 'unknown',
		});
	});

	it.each([
		['mail2.example.com', 'invalid-address'],
		['10.0.0.4', 'not-public'],
		['127.0.0.1', 'not-public'],
		['fe80::1', 'not-public'],
		['2a01:4f8:c0c:1::25', 'ipv6-off'],
	])('refuses %s as %s', async (address, refusal) => {
		expect(await checkPoolAddress({ ...INPUT, address }, deps())).toEqual({ ok: false, refusal });
	});

	it('takes a second IPv6 address once IPv6 is in use', async () => {
		const address = '2a01:4f8:c0c:1::25';
		const result = await checkPoolAddress(
			{ ...INPUT, address, current: [...INPUT.current, { ip: '2a01:4f8:c0c:1::24' }] },
			deps({ resolve6: async () => ['2a01:04f8:0c0c:0001::0025'] })
		);
		expect(result.ok && result.checks.find((c) => c.id === 'forward')?.status).toBe('pass');
	});

	it.each([
		['bound', false],
		['nat', true],
	] as const)('with the current address %s, says the host picks: %s', async (sourceBinding, is) => {
		const current = [{ ip: '203.0.113.10', sourceBinding }];
		expect(await checkPoolAddress({ ...INPUT, current }, deps())).toMatchObject({
			sharesEgress: is,
		});
	});
});

describe('checkPoolSpf', () => {
	const spf = (addresses: string[], resolveTxt?: IpPoolDnsDeps['resolveTxt']) =>
		checkPoolSpf(
			{ addresses, returnPathDomain: 'bounces.example.com', qualifier: '~all', relaySpfTerms: [] },
			deps(resolveTxt ? { resolveTxt } : {})
		);

	it('has nothing to publish when the record lists every address', async () => {
		expect(await spf(['203.0.113.10', '203.0.113.12'])).toEqual({
			status: 'covered',
			domain: 'bounces.example.com',
		});
	});

	it('adds a new address to the published record and keeps the rest of it', async () => {
		expect(
			await spf(['203.0.113.10', '203.0.113.13'], async () => [
				['v=spf1 ip4:203.0.113.10 include:relay.example.net -all'],
			])
		).toEqual({
			status: 'missing',
			domain: 'bounces.example.com',
			record: 'v=spf1 ip4:203.0.113.10 include:relay.example.net ip4:203.0.113.13 -all',
			replaces: true,
		});
	});

	it('hands out a whole record when none is published', async () => {
		expect(await spf(['203.0.113.10'], missing)).toEqual({
			status: 'missing',
			domain: 'bounces.example.com',
			record: 'v=spf1 ip4:203.0.113.10 ~all',
			replaces: false,
		});
	});

	it('lists an address once, and only addresses that receivers can see', async () => {
		const pools = ['203.0.113.10', '203.0.113.10', '10.0.0.4', 'fe80::1', '2a01:4f8:c0c:1::25'];
		expect(await spf(pools, missing)).toMatchObject({
			record: 'v=spf1 ip4:203.0.113.10 ip6:2a01:4f8:c0c:1::25 ~all',
		});
	});

	it('claims nothing when the record could not be read', async () => {
		expect(await spf(['203.0.113.10'], outage)).toEqual({ status: 'unknown' });
	});
});
