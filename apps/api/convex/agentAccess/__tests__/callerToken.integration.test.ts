/** The minted token against the keys the deployment publishes for its sessions. */

import { convexTest } from 'convex-test';
import { createLocalJWKSet, jwtVerify, type JWK } from 'jose';
import { afterEach, expect, it, vi } from 'vitest';
import { betterAuthModules, modules } from '../../__tests__/testModules';
import { components } from '../../_generated/api';
import type { ActionCtx } from '../../_generated/server';
import betterAuthSchema from '../../betterAuth/schema';
import schema from '../../schema';
import { mintCallerToken } from '../callerToken';

afterEach(() => {
	vi.unstubAllEnvs();
});

it('signs a short-lived token for the user in the organization', async () => {
	vi.stubEnv('CONVEX_SITE_URL', 'https://site.example.com');
	vi.stubEnv('SITE_URL', 'https://owlat.example');
	vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-that-is-long-enough-to-use');
	const t = convexTest(schema, modules);
	t.registerComponent('betterAuth', betterAuthSchema, betterAuthModules);
	const user = (await t.mutation(components.betterAuth.adapter.create, {
		input: {
			model: 'user',
			data: {
				name: 'Ada',
				email: 'ada@example.com',
				emailVerified: true,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		},
	} as never)) as { _id: string };

	const token = await t.run(
		async (ctx) =>
			await mintCallerToken(ctx as unknown as ActionCtx, {
				userId: user._id,
				organizationId: 'org-1',
			})
	);

	const { page } = (await t.query(components.betterAuth.adapter.findMany, {
		model: 'jwks',
		paginationOpts: { cursor: null, numItems: 5 },
	} as never)) as { page: { _id: string; publicKey: string }[] };
	const keys = page.map((row) => ({ ...(JSON.parse(row.publicKey) as JWK), kid: row._id }));
	const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet({ keys }), {
		issuer: 'https://site.example.com',
		audience: 'convex',
	});
	expect(protectedHeader.alg).toBe('RS256');
	expect(payload).toMatchObject({
		sub: user._id,
		email: 'ada@example.com',
		activeOrganizationId: 'org-1',
	});
	expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(60);
});
