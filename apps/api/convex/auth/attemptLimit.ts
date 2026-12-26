/**
 * The limits on guessing a secret at an auth endpoint.
 *
 * BetterAuth's own limiter is off (`rateLimit` in `auth.ts`): it counts in
 * module memory, which Convex does not keep between requests, and with no
 * client address it puts the whole installation into one bucket. These counts
 * are stored (`attemptCounts.ts`). Each is taken in a mutation of its own BEFORE
 * the secret is compared, so a refused or crashed request stays counted and
 * parallel guesses cannot share the last slot.
 *
 * Per client, on every endpoint of the instance, new ones included, except the
 * few in `POLLED_PATHS`. Only an address that names one client is counted, so
 * this limit is absent on installs that cannot tell their clients apart.
 *
 * Per account, on every password check, whatever the client:
 * - A sign-in counts against the address as typed, whether or not it has an
 *   account, so a refusal says nothing about that.
 * - Every other check (password change, two-factor settings) already has a
 *   session. It counts against the account's current password hash, apart from
 *   sign-ins, so strangers cannot use up what a signed-in owner needs.
 * A correct password gives its slot back, so only failures add up.
 *
 * A stranger can use up an address's sign-in allowance, and by going on can take
 * every slot that returns. Two ways in stay open to the owner meanwhile. A
 * browser that has given the current password carries a marker and has an
 * allowance of its own (`knownBrowser`). Any other browser gets the marker by
 * resetting the password.
 *
 * Two-factor codes at sign-in are limited by the two-factor plugin, which stores
 * its counts: five codes per challenge, ten failures in a row per account.
 */

import type { AuthContext, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getIP } from 'better-auth/api';
import { parseCookies } from 'better-auth/cookies';
import {
	constantTimeEqual,
	generateRandomString,
	makeSignature,
	verifyPassword,
} from 'better-auth/crypto';
import { isDisallowedIpAddress } from '@owlat/shared/ipBlocklist';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import { sha256Hex } from '../lib/aiRouting/routeDigest';
import { shard } from './attemptCounts';

/**
 * Endpoints every open tab polls. They compare no secret short enough to guess,
 * and counting them would write a row per poll.
 */
const POLLED_PATHS = new Set([
	'/get-session',
	'/convex/token',
	'/convex/jwks',
	'/convex/.well-known/openid-configuration',
]);

/**
 * Whether an address in the form `getIP` returns it is public. It expands IPv6
 * and cuts it to its /64, so `::1` arrives as all zeros and only the global
 * unicast range (2000::/3) can be told apart.
 *
 * An internal address (private, carrier-grade or link-local) is the reverse
 * proxy in front of the web app, whose `/api/auth` handler passes that on. A
 * stored bucket on it would be shared by everyone, and one caller could keep the
 * whole installation from signing in. A proxy with a public address belongs in
 * `RATE_LIMIT_TRUSTED_PROXIES`, which `getIP` skips.
 */
function isPublicIp(ip: string): boolean {
	return ip.includes(':') ? /^[23]/.test(ip) : !isDisallowedIpAddress(ip);
}

function refuseFor(retryAfter: number | null): void {
	if (retryAfter === null) return;
	throw new APIError(
		'TOO_MANY_REQUESTS',
		{ message: 'Too many requests. Please try again later.' },
		{ 'X-Retry-After': String(Math.ceil(retryAfter / 1000)) }
	);
}

const KNOWN_BROWSER_COOKIE = 'known_browser';
const KNOWN_BROWSER_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/**
 * The marker of a browser whose user has shown they know the password, as
 * `<random id>.<seal>.<signature>`. The id gives each browser its own allowance,
 * so nobody can use up another browser's. The signature covers the password
 * hash: a marker is worth nothing for another account, or once the password
 * changes. The seal covers the id alone and is checked before the account is
 * read, so a made-up marker cannot time whether an address has an account.
 */
function knownBrowserSeal(context: AuthContext, id: string) {
	return makeSignature(`${KNOWN_BROWSER_COOKIE}:${id}`, context.secret);
}

async function knownBrowserSignature(context: AuthContext, email: string, id: string) {
	const found = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
	const hash = found?.accounts.find(({ providerId }) => providerId === 'credential')?.password;
	return hash ? makeSignature(`${KNOWN_BROWSER_COOKIE}:${id}:${hash}`, context.secret) : null;
}

/** The id of a valid marker for `email`, or null. */
async function knownBrowser(
	context: AuthContext,
	headers: Headers | undefined,
	email: string
): Promise<string | null> {
	// The desktop app sends its cookies in a header of its own. `crossDomain`
	// copies them into `cookie`, but only for the endpoint, not for other hooks.
	const cookies = headers?.get('better-auth-cookie') || headers?.get('cookie') || '';
	const { name } = context.createAuthCookie(KNOWN_BROWSER_COOKIE);
	const [id, seal, signature] = parseCookies(cookies).get(name)?.split('.') ?? [];
	if (!id || !seal || !signature) return null;
	if (!constantTimeEqual(seal, await knownBrowserSeal(context, id))) return null;
	const expected = await knownBrowserSignature(context, email, id);
	return expected && constantTimeEqual(signature, expected) ? id : null;
}

/**
 * The limits for one auth instance. An instance serves one request, or several
 * one after another: what the hooks learn from the hasher and the reset callback
 * is held here until the request's after-hook.
 */
export function attemptLimits(ctx: ActionCtx) {
	/** The allowance the sign-in in progress has taken its slot from. */
	let signIn: { key: string; email: string } | null = null;
	/** The address whose owner this request has proven to be. */
	let proven: string | null = null;

	const plugin = {
		id: 'attempt-limit',
		hooks: {
			before: [
				{
					matcher: () => true,
					handler: createAuthMiddleware(async (request) => {
						if (!request.request || POLLED_PATHS.has(request.path)) return;
						const ip = getIP(request.request, request.context.options);
						if (!ip || !isPublicIp(ip)) return;
						refuseFor(
							await ctx.runMutation(internal.auth.attemptCounts.chargeClient, {
								path: request.path,
								ip,
							})
						);
					}),
				},
				{
					matcher: ({ path }) => path === '/sign-in/email',
					handler: createAuthMiddleware(async (request) => {
						const email: unknown = request.body?.email;
						// Not a sign-in attempt: the endpoint refuses the body.
						if (typeof email !== 'string') return;
						const browser = await knownBrowser(request.context, request.headers, email);
						// Lowercased exactly as the endpoint looks the account up.
						const key = browser
							? `known:${shard(browser)}`
							: `sign-in:${shard(email.toLowerCase())}`;
						refuseFor(
							await ctx.runMutation(internal.auth.attemptCounts.chargePasswordAttempt, { key })
						);
						signIn = { key, email };
					}),
				},
			],
			after: [
				{
					matcher: ({ path }) =>
						path === '/sign-in/email' || path === '/change-password' || path === '/reset-password',
					handler: createAuthMiddleware(async (request) => {
						const returned = request.context.returned as { user?: { email?: string } } | undefined;
						const email =
							request.path === '/change-password' ? returned?.user?.email : (proven ?? undefined);
						signIn = null;
						proven = null;
						if (!email) return;
						const id = generateRandomString(32);
						const signature = await knownBrowserSignature(request.context, email, id);
						if (!signature) return;
						const cookie = request.context.createAuthCookie(KNOWN_BROWSER_COOKIE, {
							maxAge: KNOWN_BROWSER_MAX_AGE_SECONDS,
						});
						const seal = await knownBrowserSeal(request.context, id);
						request.setCookie(cookie.name, `${id}.${seal}.${signature}`, cookie.attributes);
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;

	/**
	 * BetterAuth compares every password here, so an endpoint that starts asking
	 * for the current password is limited without being listed.
	 */
	async function verify(input: { hash: string; password: string }): Promise<boolean> {
		const key = signIn?.key ?? `session:${sha256Hex(input.hash)}`;
		if (!signIn) {
			refuseFor(await ctx.runMutation(internal.auth.attemptCounts.chargePasswordAttempt, { key }));
		}
		const matched = await verifyPassword(input);
		if (matched) {
			await ctx.runMutation(internal.auth.attemptCounts.refundPasswordAttempt, { key });
			if (signIn) proven = signIn.email;
		}
		return matched;
	}

	/** BetterAuth calls this once a reset link has set a new password. */
	async function onPasswordReset({ user }: { user: { email: string } }): Promise<void> {
		proven = user.email;
	}

	return { plugin, verify, onPasswordReset };
}
