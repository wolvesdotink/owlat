/**
 * The DNS reads behind the domain setup hints (`domains/setupLookups.ts`): what
 * each may answer, who may ask, and that neither can be pointed at a name of the
 * caller's choosing. No test touches the network.
 */
import { convexTest } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import { api } from '../../_generated/api';
import { modules } from '../../__tests__/testModules';

const auth = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'editor' }));
const dns = vi.hoisted(() => ({ resolveTxt: vi.fn(), resolveNs: vi.fn() }));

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

const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));

function client() {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	return t.withIdentity({
		subject: 'user-A',
		issuer: 'https://test.issuer.example',
		tokenIdentifier: 'https://test.issuer.example|user-A',
	});
}

beforeEach(() => {
	auth.role = 'owner';
	dns.resolveTxt.mockReset().mockImplementation(() => fail('ENODATA'));
	dns.resolveNs.mockReset().mockImplementation(() => fail('ENODATA'));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('suggestMergedSpf', () => {
	const OURS = 'v=spf1 ip4:192.0.2.10 ~all';

	async function suggest(spf: { host: string; value: string } | null) {
		const t = client();
		const domainId = await t.run((ctx) =>
			ctx.db.insert('domains', {
				domain: 'example.com',
				status: 'pending',
				dnsRecords: spf ? { spf: { type: 'TXT', ...spf } } : {},
				createdAt: 1,
				updatedAt: 1,
			})
		);
		return await t.action(api.domains.setupLookups.suggestMergedSpf, { domainId });
	}

	it('merges ours into the record the domain publishes, and returns no other TXT value', async () => {
		dns.resolveTxt.mockResolvedValue([
			['site-verification=abc'],
			// A record over 255 bytes arrives in chunks that join without a separator.
			['v=spf1 include:_spf.', 'example.net -all'],
		]);
		expect(await suggest({ host: '@', value: OURS })).toEqual({
			existing: 'v=spf1 include:_spf.example.net -all',
			merged: 'v=spf1 include:_spf.example.net ip4:192.0.2.10 -all',
		});
		expect(dns.resolveTxt).toHaveBeenCalledExactlyOnceWith('example.com');
	});

	it('looks where the record is published, not always at the domain itself', async () => {
		await suggest({ host: 'send', value: OURS });
		expect(dns.resolveTxt).toHaveBeenCalledExactlyOnceWith('send.example.com');
	});

	it.each(['ENOTFOUND', 'ENODATA', 'ETIMEOUT', 'ESERVFAIL'])(
		'has no suggestion after %s',
		async (code) => {
			dns.resolveTxt.mockImplementation(() => fail(code));
			expect(await suggest({ host: '@', value: OURS })).toBeNull();
		}
	);

	it('asks nothing for a domain without an SPF record of ours', async () => {
		expect(await suggest(null)).toBeNull();
		expect(dns.resolveTxt).not.toHaveBeenCalled();
	});
});

describe('checkZoneExists', () => {
	const check = (domain: string, t = client()) =>
		t.action(api.domains.setupLookups.checkZoneExists, { domain });

	it('says true for a delegated zone, and only that', async () => {
		dns.resolveNs.mockResolvedValue(['ns1.example.net']);
		expect(await check('example.com')).toBe(true);
	});

	it('says false only when DNS says there is no such name', async () => {
		dns.resolveNs.mockImplementation(() => fail('ENOTFOUND'));
		expect(await check('exmaple.com')).toBe(false);
	});

	it.each(['ENODATA', 'ETIMEOUT', 'ESERVFAIL', 'EREFUSED'])(
		'cannot tell after %s',
		async (code) => {
			dns.resolveNs.mockImplementation(() => fail(code));
			expect(await check('example.com')).toBeNull();
		}
	);

	it('asks for the registrable zone of whatever was typed', async () => {
		dns.resolveNs.mockResolvedValue(['ns1.example.net']);
		await check('secret.host.example.com');
		expect(dns.resolveNs).toHaveBeenCalledExactlyOnceWith('example.com');
	});

	it.each(['', 'localhost', '192.0.2.10', 'com', 'not a domain'])(
		'makes no lookup for %j',
		async (name) => {
			expect(await check(name)).toBeNull();
			expect(dns.resolveNs).not.toHaveBeenCalled();
		}
	);

	it('is refused to an editor before any lookup', async () => {
		auth.role = 'editor';
		await expect(check('example.com')).rejects.toThrow(/forbidden/);
		expect(dns.resolveNs).not.toHaveBeenCalled();
	});

	it('stops looking once the rate limit is spent', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		dns.resolveNs.mockResolvedValue(['ns1.example.net']);
		const t = client();
		for (let call = 0; call < 20; call++) expect(await check('example.com', t)).toBe(true);
		expect(await check('example.com', t)).toBeNull();
		expect(dns.resolveNs).toHaveBeenCalledTimes(20);
	});
});
