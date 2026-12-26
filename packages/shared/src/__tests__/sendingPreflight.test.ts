import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSendingPreflight, type SendingPreflightDeps } from '../sendingPreflight';

/**
 * The setup check, with every resolver and socket injected. The addresses are
 * documentation addresses, which the check treats as public.
 */

const IP = '192.0.2.10';
const HOST = 'mail.example.com';
const SPAMHAUS = '10.2.0.192.zen.spamhaus.org';
const SPAMCOP = '10.2.0.192.bl.spamcop.net';

function coded(code: string, extra: object = {}): Error {
	return Object.assign(new Error(code), { code, ...extra });
}

const timedOut = async () => {
	throw coded('ETIMEDOUT', { connected: false });
};

interface World {
	/** A records, by name; an Error is thrown. Anything else is NXDOMAIN. */
	a?: Record<string, string[] | Error>;
	aaaa?: Record<string, string[]>;
	ptr?: Record<string, string[]>;
	source?: { ipv4?: string; ipv6?: string };
	exchange?: SendingPreflightDeps['exchange'];
}

function deps(world: World = {}) {
	const lookup = (table: Record<string, string[] | Error> = {}) =>
		vi.fn(async (name: string) => {
			if (name.startsWith('mx.')) return ['198.51.100.1'];
			const answer = table[name];
			if (answer instanceof Error) throw answer;
			if (!answer) throw coded('ENOTFOUND');
			return answer;
		});
	const source = world.source ?? { ipv4: IP };
	return {
		resolveMx: vi.fn(async (domain: string) => [
			{ exchange: `backup.${domain}`, priority: 20 },
			{ exchange: `mx.${domain}`, priority: 10 },
		]),
		resolve4: lookup(world.a ?? { [HOST]: [IP] }),
		resolve6: lookup(world.aaaa),
		reverse: vi.fn(async (ip: string) => {
			const names = (world.ptr ?? { [IP]: [HOST] })[ip];
			if (!names) throw coded('ENOTFOUND');
			return names;
		}),
		sourceAddress: vi.fn(async (family: 'ipv4' | 'ipv6') => source[family]),
		exchange: vi.fn(world.exchange ?? (async () => [`250 mx at your service, [${IP}]`])),
	} satisfies SendingPreflightDeps;
}

const status = (report: { blocklists: { name: string; status: string }[] }, name: string) =>
	report.blocklists.find((list) => list.name === name)?.status;

afterEach(() => {
	vi.useRealTimers();
});

describe('runSendingPreflight', () => {
	it('calls a server with an open port, confirmed PTR and no listing ready to send', async () => {
		const world = deps();
		const report = await runSendingPreflight([], world);
		expect(report).toMatchObject({
			address: IP,
			port25: 'open',
			reverseDns: 'ok',
			ptrNames: [HOST],
			problems: [],
			recommendation: 'direct',
		});
		expect(status(report, 'Spamhaus')).toBe('clean');
		// The lowest-priority MX of each provider, introduced by address literal.
		expect(world.exchange).toHaveBeenCalledTimes(3);
		expect(world.exchange).toHaveBeenCalledWith(
			expect.objectContaining({ port: 25, ehloName: `[${IP}]` })
		);
	});

	it('recommends a relay when every provider stays silent on port 25', async () => {
		const report = await runSendingPreflight([], deps({ exchange: timedOut }));
		expect(report.port25).toBe('blocked');
		expect(report.recommendation).toBe('relay');
		expect(report.problems.map((problem) => problem.id)).toEqual(['port25_blocked']);
		// The address is on the interface, so the DNS checks still ran.
		expect(report.reverseDns).toBe('ok');
	});

	it('counts a server that refuses the session as reached', async () => {
		const report = await runSendingPreflight(
			[],
			deps({
				exchange: async () => {
					throw coded('EPROTO', { connected: true });
				},
			})
		);
		expect(report.port25).toBe('open');
	});

	it.each(['ECONNREFUSED', 'ENETUNREACH'])('does not call %s a block', async (code) => {
		const report = await runSendingPreflight(
			[],
			deps({
				exchange: async () => {
					throw coded(code, { connected: false });
				},
			})
		);
		expect(report).toMatchObject({ port25: 'unknown', problems: [], recommendation: 'unknown' });
	});

	it.each([
		['no PTR', { ptr: {} }, 'no_ptr'],
		['a PTR that points elsewhere', { a: { [HOST]: ['192.0.2.99'] } }, 'fcrdns_mismatch'],
	])('reports %s as something to fix', async (_label, world, id) => {
		const report = await runSendingPreflight([], deps(world));
		expect(report).toMatchObject({ reverseDns: 'failed', recommendation: 'relay' });
		expect(report.problems.map((problem) => problem.id)).toEqual([id]);
	});

	it('names the list and the Spamhaus sub-list for a listing', async () => {
		const report = await runSendingPreflight(
			[],
			deps({ a: { [HOST]: [IP], [SPAMHAUS]: ['127.0.0.10'], [SPAMCOP]: ['127.0.0.2'] } })
		);
		expect(status(report, 'Spamhaus')).toBe('listed');
		expect(report.problems).toEqual([
			expect.objectContaining({ id: 'spamhaus_pbl', list: 'Spamhaus' }),
			expect.objectContaining({ id: 'zone_listed', list: 'SpamCop' }),
		]);
		expect(report.recommendation).toBe('relay');
	});

	it.each([
		['a refusal of a public resolver', ['127.255.255.254']],
		['a rate limit', ['127.255.255.255']],
		['a rewritten NXDOMAIN', ['198.51.100.7']],
		['a resolver failure', coded('ESERVFAIL')],
	])('reads %s from Spamhaus as "could not check", never as listed', async (_label, answer) => {
		const report = await runSendingPreflight([], deps({ a: { [HOST]: [IP], [SPAMHAUS]: answer } }));
		expect(status(report, 'Spamhaus')).toBe('unknown');
		expect(report).toMatchObject({ problems: [], recommendation: 'unknown' });
	});

	it('behind NAT, checks the address the receivers saw', async () => {
		const world = deps({ source: { ipv4: '10.0.0.5' } });
		const report = await runSendingPreflight([], world);
		expect(report).toMatchObject({ address: IP, recommendation: 'direct' });
		expect(world.reverse).toHaveBeenCalledWith(IP);
	});

	it('behind NAT with port 25 closed, looks up no address and says so', async () => {
		const world = deps({ source: { ipv4: '10.0.0.5' }, exchange: timedOut });
		const report = await runSendingPreflight([], world);
		expect(report).toMatchObject({
			address: null,
			port25: 'blocked',
			reverseDns: 'unknown',
			blocklists: [],
			recommendation: 'relay',
		});
		expect(world.reverse).not.toHaveBeenCalled();
	});

	it('trusts no address when the receivers disagree', async () => {
		let call = 0;
		const report = await runSendingPreflight(
			[],
			deps({
				source: { ipv4: '10.0.0.5' },
				exchange: async () => [`250 mx Hello [192.0.2.${++call}]`],
			})
		);
		expect(report).toMatchObject({ address: null, port25: 'open', recommendation: 'unknown' });
	});

	it('prefers a public address the operator already named', async () => {
		const report = await runSendingPreflight(['', '127.0.0.1', ' 192.0.2.77 '], deps({ ptr: {} }));
		expect(report.address).toBe('192.0.2.77');
	});

	it('on an IPv6-only server, checks over IPv6 and asks for an IPv4 address', async () => {
		const ipv6 = '2001:db8::10';
		const world = deps({
			source: { ipv6 },
			ptr: { [ipv6]: [HOST] },
			aaaa: { [HOST]: [ipv6] },
			exchange: async () => ['250 mx Hello [2001:db8::10]'],
		});
		const report = await runSendingPreflight([], world);
		expect(report).toMatchObject({
			address: ipv6,
			port25: 'open',
			reverseDns: 'ok',
			recommendation: 'relay',
		});
		expect(report.problems.map((problem) => problem.id)).toEqual(['no_ipv4']);
		expect(report.blocklists.map((list) => list.name)).toEqual(['Spamhaus']);
		expect(world.exchange).toHaveBeenCalledWith(
			expect.objectContaining({ ehloName: `[IPv6:${ipv6}]` })
		);
	});

	it('without any network, reports "could not check" and connects nowhere', async () => {
		// A private IPv6 address alone is no way out either.
		const world = deps({ source: { ipv6: 'fd00::5' } });
		const report = await runSendingPreflight([], world);
		expect(report).toMatchObject({
			address: null,
			port25: 'unknown',
			reverseDns: 'unknown',
			problems: [],
			recommendation: 'unknown',
		});
		expect(world.exchange).not.toHaveBeenCalled();
	});

	it('finishes with "could not check" when no resolver ever answers', async () => {
		vi.useFakeTimers();
		const never = () => new Promise<never>(() => undefined);
		const pending = runSendingPreflight([], {
			...deps(),
			resolveMx: never,
			resolve4: never,
			reverse: never,
		});
		await vi.runAllTimersAsync();
		await expect(pending).resolves.toMatchObject({
			port25: 'unknown',
			reverseDns: 'unknown',
			recommendation: 'unknown',
		});
	});
});
