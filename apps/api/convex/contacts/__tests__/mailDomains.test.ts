/**
 * The CSV import's domain check (`contacts/mailDomains.ts`): what DNS has to
 * say before a domain counts as unable to receive mail, that anything short of
 * that stays unknown, and that the work is bounded. No test touches the network.
 */
import { convexTest } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import { api } from '../../_generated/api';

const auth = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'editor' }));
const dns = vi.hoisted(() => ({
	resolveMx: vi.fn(),
	resolve4: vi.fn(),
	resolve6: vi.fn(),
	cancel: vi.fn(),
}));

vi.mock('node:dns/promises', async () => ({
	...(await vi.importActual<object>('node:dns/promises')),
	Resolver: vi.fn(function () {
		return dns;
	}),
}));

vi.mock('../../lib/sessionOrganization', async () => {
	const member = async () => ({
		userId: 'user-A',
		role: auth.role,
		activeOrganizationId: 'org-1',
	});
	return {
		...(await vi.importActual('../../lib/sessionOrganization')),
		requireOrgMember: vi.fn(member),
		requireOrgPermission: vi.fn(async () => {
			if (auth.role === 'editor') throw new Error('forbidden');
			return member();
		}),
	};
});

import { CHECK_BUDGET_MS, checkDomains, MAX_DOMAINS_PER_CHECK } from '../mailDomains';

// Vite keys siblings in this subtree as '../X', which convex-test would never match.
const modules = Object.fromEntries(
	Object.entries(import.meta.glob('../../**/*.*s')).map(([key, load]) => [
		key.startsWith('../../') ? key : `../../contacts/${key.slice(3)}`,
		load,
	])
);

const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
const mx = (...records: Array<[number, string]>) =>
	Promise.resolve(records.map(([priority, exchange]) => ({ priority, exchange })));

/** The cache outlives a test, so every test names domains of its own. */
let testNumber = 0;
const domain = (name: string) => `${name}-${testNumber}.example`;

beforeEach(() => {
	testNumber++;
	auth.role = 'owner';
	dns.resolveMx.mockReset().mockImplementation(() => mx([10, 'mx.example.net']));
	dns.resolve4.mockReset().mockImplementation(() => fail('ENODATA'));
	dns.resolve6.mockReset().mockImplementation(() => fail('ENODATA'));
	dns.cancel.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
});

async function verdictOf(name: string) {
	const { undeliverable, unknown } = await checkDomains([name]);
	if (undeliverable.includes(name)) return 'undeliverable';
	return unknown.includes(name) ? 'unknown' : 'deliverable';
}

describe('checkDomains', () => {
	it('accepts a domain with an MX record without asking for its address', async () => {
		expect(await verdictOf(domain('mx'))).toBe('deliverable');
		expect(dns.resolve4).not.toHaveBeenCalled();
	});

	it.each([
		['IPv4', 'resolve4', '192.0.2.10'],
		['IPv6', 'resolve6', '2001:db8::10'],
	] as const)('accepts a domain without MX that has an %s address', async (_, method, address) => {
		dns.resolveMx.mockImplementation(() => fail('ENODATA'));
		dns[method].mockResolvedValue([address]);
		expect(await verdictOf(domain('address'))).toBe('deliverable');
	});

	it('refuses a null MX, a missing domain, and a domain without MX or address', async () => {
		dns.resolveMx.mockImplementationOnce(() => mx([0, '']));
		expect(await verdictOf(domain('null-mx'))).toBe('undeliverable');
		dns.resolveMx.mockImplementationOnce(() => fail('ENOTFOUND'));
		expect(await verdictOf(domain('missing'))).toBe('undeliverable');
		dns.resolveMx.mockImplementationOnce(() => fail('ENODATA'));
		expect(await verdictOf(domain('empty'))).toBe('undeliverable');
	});

	it.each(['ETIMEOUT', 'ESERVFAIL', 'EREFUSED', 'ECONNREFUSED', 'EBADNAME'])(
		'leaves a domain unknown when the MX lookup fails with %s',
		async (code) => {
			dns.resolveMx.mockImplementation(() => fail(code));
			expect(await verdictOf(domain('failing'))).toBe('unknown');
		}
	);

	it('leaves a domain unknown when only one address lookup answered', async () => {
		dns.resolveMx.mockImplementation(() => fail('ENODATA'));
		dns.resolve6.mockImplementation(() => fail('ETIMEOUT'));
		expect(await verdictOf(domain('half'))).toBe('unknown');
	});

	it('asks once per domain, whatever its spelling, and remembers the answer', async () => {
		const name = domain('once');
		await checkDomains([name, name.toUpperCase(), `${name}.`]);
		await checkDomains([name]);
		expect(dns.resolveMx).toHaveBeenCalledTimes(1);
	});

	it('asks again after a lookup that did not answer', async () => {
		const name = domain('retry');
		dns.resolveMx.mockImplementationOnce(() => fail('ESERVFAIL'));
		expect(await verdictOf(name)).toBe('unknown');
		expect(await verdictOf(name)).toBe('deliverable');
	});

	it('stops at the time budget and reports what is left as unknown', async () => {
		vi.useFakeTimers();
		const rejecters: Array<(error: Error) => void> = [];
		dns.resolveMx.mockImplementation(() => new Promise((_, reject) => rejecters.push(reject)));
		dns.cancel.mockImplementation(() => {
			for (const reject of rejecters) {
				reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' }));
			}
		});
		const names = Array.from({ length: 60 }, (_, i) => domain(`slow-${i}`));
		const pending = checkDomains(names);
		await vi.advanceTimersByTimeAsync(CHECK_BUDGET_MS);
		const result = await pending;
		expect(result.undeliverable).toEqual([]);
		expect(new Set(result.unknown)).toEqual(new Set(names));
		// Only the first round was ever started.
		expect(dns.resolveMx.mock.calls.length).toBeLessThan(names.length);
	});
});

describe('checkMailDomains', () => {
	function client() {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		return t.withIdentity({
			subject: 'user-A',
			issuer: 'https://test.issuer.example',
			tokenIdentifier: 'https://test.issuer.example|user-A',
		});
	}

	it('is refused to an editor before any lookup', async () => {
		auth.role = 'editor';
		await expect(
			client().action(api.contacts.mailDomains.checkMailDomains, { domains: [domain('a')] })
		).rejects.toThrow(/forbidden/);
		expect(dns.resolveMx).not.toHaveBeenCalled();
	});

	it('names the domains that cannot receive mail', async () => {
		const [good, bad] = [domain('good'), domain('bad')];
		dns.resolveMx.mockImplementation((name: string) =>
			name === bad ? fail('ENOTFOUND') : mx([10, 'mx.example.net'])
		);
		expect(
			await client().action(api.contacts.mailDomains.checkMailDomains, { domains: [good, bad] })
		).toEqual({ undeliverable: [bad], unknown: [] });
	});

	it('refuses an oversized call, and answers unknown once the rate limit is spent', async () => {
		const t = client();
		const check = (domains: string[]) =>
			t.action(api.contacts.mailDomains.checkMailDomains, { domains });
		await expect(
			check(Array.from({ length: MAX_DOMAINS_PER_CHECK + 1 }, (_, i) => `d${i}.example`))
		).rejects.toThrow(/250/);

		const name = domain('limited');
		vi.useFakeTimers({ toFake: ['Date'] });
		for (let call = 0; call < 40; call++) await check([name]);
		expect(await check([name])).toEqual({ undeliverable: [], unknown: [name] });
	});
});
