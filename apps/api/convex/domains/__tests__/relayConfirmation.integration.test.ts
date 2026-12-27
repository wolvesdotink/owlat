/**
 * An admin's word that a domain is set up at a relay that cannot be asked, and
 * what the fallback makes of it.
 */

import { describe, expect, it } from 'vitest';
import { api } from '../../_generated/api';
import type { Doc } from '../../_generated/dataModel';
import { ADMIN, EDITOR, as, authzHarness, type Harness } from '../../__tests__/queryAuthzFixtures';
import { relayDomainVerified } from '../../lib/sendProviders/relayDomainVerification';

const NOW = 1_800_000_000_000;
const DOMAIN = 'news.example.com';

async function seedDomain(t: Harness, fields: Partial<Doc<'domains'>> = {}) {
	return await t.run((ctx) =>
		ctx.db.insert('domains', {
			domain: DOMAIN,
			status: 'verified',
			providerType: 'mta',
			dnsRecords: {},
			createdAt: NOW,
			updatedAt: NOW,
			...fields,
		})
	);
}

const isAccepted = (t: Harness, kind: string) =>
	t.run((ctx) => relayDomainVerified(ctx, DOMAIN, kind, NOW));

const confirm = api.domains.relayConfirmation.confirmRelayDomain;

describe('confirmRelayDomain', () => {
	it('lets the fallback carry the domain, until it is taken back', async () => {
		const { t, seed } = await authzHarness();
		const domainId = await seedDomain(t);
		const admin = as(t, seed, ADMIN);
		expect(await isAccepted(t, 'resend')).toBe(false);

		await admin.mutation(confirm, { domainId, providerType: 'resend', isConfirmed: true });
		// Said twice, written once.
		await admin.mutation(confirm, { domainId, providerType: 'resend', isConfirmed: true });
		expect(await isAccepted(t, 'resend')).toBe(true);
		expect(await isAccepted(t, 'smtp')).toBe(false);

		await admin.mutation(confirm, { domainId, providerType: 'resend', isConfirmed: false });
		expect(await isAccepted(t, 'resend')).toBe(false);

		const actions = await t.run(async (ctx) =>
			(await ctx.db.query('auditLogs').collect()).map((row) => row.action)
		);
		expect(actions).toEqual([
			'sending_domain.relay_confirmed',
			'sending_domain.relay_confirmation_removed',
		]);
	});

	it('is refused where a provider can be asked, and for our own server', async () => {
		const { t, seed } = await authzHarness();
		const domainId = await seedDomain(t);
		for (const providerType of ['ses', 'mandrill', 'mta', 'postmark']) {
			await expect(
				as(t, seed, ADMIN).mutation(confirm, { domainId, providerType, isConfirmed: true })
			).rejects.toThrow();
		}
	});

	it('is refused to an editor and for a domain Owlat has not verified', async () => {
		const { t, seed } = await authzHarness();
		const domainId = await seedDomain(t, { status: 'pending' });
		const args = { domainId, providerType: 'resend', isConfirmed: true };
		await expect(as(t, seed, ADMIN).mutation(confirm, args)).rejects.toThrow();
		await t.run((ctx) => ctx.db.patch(domainId, { status: 'verified' }));
		await expect(as(t, seed, EDITOR).mutation(confirm, args)).rejects.toThrow();
	});
});

describe('relayDomainVerified with a stored confirmation', () => {
	it('counts only while Owlat has the domain verified', async () => {
		const { t } = await authzHarness();
		await seedDomain(t, { status: 'failed', confirmedRelayKinds: ['resend'] });
		expect(await isAccepted(t, 'resend')).toBe(false);
	});

	it('never replaces a proof that could be had, nor turns our server into a fallback', async () => {
		const { t } = await authzHarness();
		await seedDomain(t, { confirmedRelayKinds: ['ses', 'mandrill', 'mta', 'postmark'] });
		for (const kind of ['ses', 'mandrill', 'mta', 'postmark']) {
			expect(await isAccepted(t, kind)).toBe(false);
		}
	});
});
