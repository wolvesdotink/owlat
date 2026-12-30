/**
 * A short-lived Convex token for the person an API key acts as, signed like the
 * one the app gets for a session (`auth/auth.ts` definePayload). It is what lets
 * an operation run the app's own public function, with that function's own
 * permission checks, instead of a second copy of it.
 *
 * It goes only to this deployment and its web server, and never into an answer.
 */

import type { GenericEndpointContext } from 'better-auth';
import { signJWT, type JwtOptions } from 'better-auth/plugins/jwt';
import type { ActionCtx } from '../_generated/server';
import { convexTokenClaims, createAuth } from '../auth/auth';
import { getRequired } from '../lib/env';

/** Long enough for one call to start; an action that runs longer is not cut off. */
const LIFETIME = '60s';
const ALGORITHM = 'RS256';

interface StoredKey {
	id: string;
	publicKey: string;
	privateKey: string;
	createdAt: Date | number;
	expiresAt?: Date | number | null;
}

function signingOptions(): JwtOptions {
	return {
		jwt: { issuer: getRequired('CONVEX_SITE_URL'), audience: 'convex', expirationTime: LIFETIME },
		jwks: { keyPairConfig: { alg: ALGORITHM } },
		adapter: {
			// The Convex adapter answers dates as numbers, and the signer compares Dates.
			getJwks: async (ctx) => {
				const keys = await ctx.context.adapter.findMany<StoredKey>({ model: 'jwks' });
				return keys.map(({ expiresAt, ...key }) => ({
					...key,
					createdAt: new Date(key.createdAt),
					...(expiresAt ? { expiresAt: new Date(expiresAt) } : {}),
				}));
			},
		},
	};
}

export async function mintCallerToken(
	ctx: ActionCtx,
	caller: { userId: string; organizationId: string }
): Promise<string> {
	const context = await createAuth(ctx).$context;
	const user = await context.internalAdapter.findUserById(caller.userId);
	if (!user) throw new Error('The creator of the API key has no user record');
	return await signJWT({ context } as unknown as GenericEndpointContext, {
		options: signingOptions(),
		payload: {
			...convexTokenClaims(user, caller.organizationId),
			iat: Math.floor(Date.now() / 1000),
			sub: caller.userId,
		},
		signingAlgorithm: ALGORITHM,
	});
}
