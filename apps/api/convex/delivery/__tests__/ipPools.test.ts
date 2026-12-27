/**
 * Who may ask about the sending pools: owners and admins only, and a refused
 * caller triggers no DNS lookup and no call to the mail server.
 */
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import { api } from '../../_generated/api';
import type * as SessionOrganization from '../../lib/sessionOrganization';
import { modules } from './helpers/convexModules';

const session = vi.hoisted(() => ({ role: 'editor' as SessionOrganization.OrganizationRole }));
vi.mock('../../lib/sessionOrganization', async (importOriginal) => {
	const actual = await importOriginal<typeof SessionOrganization>();
	const context = () => ({ userId: 'user-1', role: session.role, activeOrganizationId: 'org-1' });
	return {
		...actual,
		requireOrgMember: vi.fn(async () => context()),
		requireOrgPermission: vi.fn(
			async (_ctx: unknown, permission: SessionOrganization.Permission) => {
				if (!actual.hasPermission(session.role, permission)) throw new Error('not permitted');
				return context();
			}
		),
	};
});

const dns = vi.hoisted(() => ({
	reverse: vi.fn(async () => ['mail.example.com']),
	resolve4: vi.fn(async () => ['203.0.113.12']),
	resolve6: vi.fn(async () => []),
	resolveTxt: vi.fn(async () => [['v=spf1 ip4:203.0.113.12 ~all']]),
}));
vi.mock('node:dns/promises', () => ({ default: dns, ...dns }));

const fetchMock = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal('fetch', fetchMock);
	vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounces.example.com');
	vi.stubEnv('EHLO_HOSTNAME', 'mail.example.com');
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const calls = {
	checkAddress: (t: ReturnType<typeof convexTest>) =>
		t.action(api.delivery.ipPools.checkAddress, { address: '203.0.113.12' }),
	checkSpf: (t: ReturnType<typeof convexTest>) =>
		t.action(api.delivery.ipPools.checkSpf, { addresses: ['203.0.113.12'] }),
	refresh: (t: ReturnType<typeof convexTest>) =>
		t.action(api.delivery.ipPools.refresh, { recheckIdentity: true }),
};

describe('the sending pool actions', () => {
	it.each(Object.entries(calls))('refuse an editor before doing anything: %s', async (_, call) => {
		session.role = 'editor';
		await expect(call(convexTest(schema, modules))).rejects.toThrow('not permitted');
		for (const lookup of Object.values(dns)) expect(lookup).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('answer an admin', async () => {
		session.role = 'admin';
		const t = convexTest(schema, modules);
		expect(await calls.checkSpf(t)).toEqual({ status: 'covered', domain: 'bounces.example.com' });
		const address = await calls.checkAddress(t);
		expect(address.ok && address.checks.map((check) => check.status)).toEqual([
			'pass',
			'pass',
			'pass',
			'pass',
		]);
	});
});
