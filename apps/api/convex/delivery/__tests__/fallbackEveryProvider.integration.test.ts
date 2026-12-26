/**
 * Every built-in provider as the fallback: an admin chooses it, the domain is
 * proven or confirmed, and mail our own server has no room for goes there.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseWriter } from '../../_generated/server';
import type { Id } from '../../_generated/dataModel';
import { api } from '../../_generated/api';
import { createTestDomain } from '../../__tests__/factories';
import { ADMIN, as, authzHarness } from '../../__tests__/queryAuthzFixtures';
import { providerFor } from '../../lib/sendProviders';
import { SEND_PROVIDER_CATALOG } from '../../lib/sendProviders/catalog';
import {
	resolveGovernedRelayRouteFromDb,
	resolveLastMileRoutePlanFromDb,
} from '../../lib/sendProviders/route';
import { isDefiniteRelayRefusal } from '../relayRefusal';

const NOW = Date.UTC(2026, 10, 1, 12);
const DOMAIN = 'example.com';
type Seed = (ctx: { db: DatabaseWriter }, domainId: Id<'domains'>) => Promise<unknown>;

const seedSesProof: Seed = (ctx, domainId) =>
	ctx.db.insert('sendingDomainSesIdentities', {
		domainId,
		dkimTokens: ['token-one'],
		verificationToken: 'proof',
		dnsRecords: { mailFrom: [{ type: 'MX', host: 'bounce', value: 'feedback-smtp.example.com' }] },
		verificationResults: {
			dkim: [{ verified: true, lastChecked: NOW }],
			mailFrom: [{ verified: true, lastChecked: NOW }],
		},
		isProviderVerified: true,
		verifiedAt: NOW,
		createdAt: NOW,
		updatedAt: NOW,
	});

const seedMandrillProof: Seed = (ctx) =>
	ctx.db.insert('sendingDomainRelayIdentities', {
		organizationId: 'org-a',
		domain: DOMAIN,
		providerKind: 'mandrill',
		status: 'verified',
		spf: { isValid: true },
		dkim: { isValid: true },
		lastCheckedAt: NOW,
		nextCheckDueAt: NOW + 86_400_000,
		createdAt: NOW,
		updatedAt: NOW,
	});

/** `proof` is what the provider's own answer leaves behind; without one an admin confirms. */
const PROVIDERS: readonly {
	kind: 'ses' | 'mandrill' | 'resend' | 'smtp' | 'emailit';
	env: Record<string, string>;
	proof?: Seed;
	/** How the provider says that the From domain or the login is not accepted. */
	refusals: readonly { message: string; status?: number }[];
}[] = [
	{
		kind: 'ses',
		env: {
			AWS_SES_REGION: 'eu-central-1',
			AWS_SES_ACCESS_KEY_ID: 'access',
			AWS_SES_SECRET_ACCESS_KEY: 'secret',
		},
		proof: seedSesProof,
		refusals: [
			{ message: 'MessageRejected: Email address is not verified.', status: 400 },
			{ message: 'InvalidClientTokenId: The security token is invalid.', status: 403 },
		],
	},
	{
		kind: 'mandrill',
		env: { MANDRILL_API_KEY: 'key' },
		proof: seedMandrillProof,
		refusals: [
			{ message: 'rejected: unsigned' },
			{ message: 'Invalid_Key: Invalid API key', status: 500 },
			{ message: 'PaymentRequired: The requested feature requires payment.', status: 500 },
		],
	},
	{
		kind: 'resend',
		env: { RESEND_API_KEY: 'key' },
		refusals: [
			{ message: 'The example.com domain is not verified.', status: 403 },
			{ message: 'API key is invalid', status: 401 },
		],
	},
	{
		kind: 'smtp',
		env: {
			SMTP_RELAY_HOST: 'smtp.example.net',
			SMTP_RELAY_USERNAME: 'user',
			SMTP_RELAY_PASSWORD: 'secret',
		},
		refusals: [
			// Amazon SES over SMTP.
			{ message: 'Message rejected: Email address is not verified.', status: 554 },
			{ message: 'Authentication Credentials Invalid', status: 535 },
		],
	},
	{
		kind: 'emailit',
		env: { EMAILIT_API_KEY: 'key' },
		refusals: [{ message: 'Unauthorized', status: 401 }],
	},
];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
	vi.setSystemTime(NOW);
	vi.stubEnv('EMAIL_PROVIDER', 'mta');
	vi.stubEnv('MTA_API_URL', 'http://mta:3100');
	vi.stubEnv('MTA_API_KEY', 'test-key');
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it('covers every provider in the catalog but our own server', () => {
	const kinds = SEND_PROVIDER_CATALOG.filter((entry) => entry.tier !== 'plugin').map(
		(entry) => entry.kind
	);
	expect([...PROVIDERS.map(({ kind }) => kind), 'mta'].sort()).toEqual([...kinds].sort());
});

describe.each(PROVIDERS)('$kind as the fallback', ({ kind, env, proof, refusals }) => {
	beforeEach(() => {
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	});

	it('takes what our own server has no room for, once the domain is set up there', async () => {
		const { t, seed } = await authzHarness();
		const admin = as(t, seed, ADMIN);
		const domainId = await t.run((ctx) =>
			ctx.db.insert(
				'domains',
				createTestDomain({ domain: DOMAIN, status: 'verified', providerType: 'mta' })
			)
		);
		await admin.mutation(api.delivery.fallbackProvider.setFallbackProvider, { providerType: kind });
		const message = { to: 'person@gmail.com', from: `Owlat <sender@${DOMAIN}>` };
		const plan = () =>
			t.run((ctx) => resolveLastMileRoutePlanFromDb(ctx, 'transactional', message));
		const handedBack = () =>
			t.run((ctx) =>
				resolveGovernedRelayRouteFromDb(ctx, 'transactional', {
					...message,
					forceRelayReason: 'warmup_overflow',
				})
			);

		// Without the domain the mail waits for our own server.
		expect(await plan()).toMatchObject({
			route: { providerType: 'mta' },
			fallback: { isUsable: false },
		});
		expect(await handedBack()).toMatchObject({ route: { providerType: 'mta' } });

		if (proof) await t.run((ctx) => proof(ctx, domainId));
		else {
			await admin.mutation(api.domains.relayConfirmation.confirmRelayDomain, {
				domainId,
				providerType: kind,
				isConfirmed: true,
			});
		}

		expect(await plan()).toMatchObject({
			route: { providerType: 'mta' },
			fallback: { isUsable: true, takesOverflow: true },
		});
		expect(await handedBack()).toMatchObject({
			route: {
				providerType: kind,
				source: 'deliverability_fallback',
				deliverabilityReason: 'warmup_overflow',
			},
		});
	});

	it.each(refusals)('keeps the mail when it answers "$message"', ({ message, status }) => {
		const errorCode = providerFor(kind).categorizeError(message, status);
		expect(isDefiniteRelayRefusal({ success: false, errorMessage: message, errorCode })).toBe(true);
	});
});
