import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { generateRandomString } from 'better-auth/crypto';

const TOKEN_LIFETIME_MS = 3 * 60 * 1000;

/**
 * Mints the one-time token of the desktop "connect an existing server"
 * handshake. The /desktop/connect browser page calls the route below with its
 * session cookie and hands the token to the app via `owlat://auth?ott=`; the app
 * redeems it on `/cross-domain/one-time-token/verify`, which the `crossDomain`
 * plugin serves.
 *
 * Better Auth's own `oneTimeToken` plugin cannot mint it: it stores tokens under
 * `one-time-token:`, and `crossDomain` only looks under `cross-domain-ott:`, so
 * every redemption would fail as an invalid token. Both paths are fixed by
 * desktop builds already installed. The round trip is covered by
 * betterAuthAdapter.integration.test.ts.
 */
export const desktopConnectToken = () =>
	({
		id: 'desktop-connect-token',
		endpoints: {
			generateOneTimeToken: createAuthEndpoint(
				'/one-time-token/generate',
				{ method: 'GET', use: [sessionMiddleware] },
				async (ctx) => {
					const token = generateRandomString(32);
					await ctx.context.internalAdapter.createVerificationValue({
						value: ctx.context.session.session.token,
						identifier: `cross-domain-ott:${token}`,
						expiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS),
					});
					return ctx.json({ token });
				}
			),
		},
	}) satisfies BetterAuthPlugin;
