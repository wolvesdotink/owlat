/**
 * How much auth mail one address can be sent, and one client can ask for.
 *
 * Anyone who knows an address can ask for its password-reset or verification
 * mail, so without a cap a stranger could fill that inbox from the domain that
 * carries login mail. BetterAuth's own limiter does not help: it counts per
 * client in module memory, which Convex does not keep between requests.
 *
 * The recipient limit is charged in BetterAuth's mail hooks, which run only once
 * an account was found, and it HOLDS the mail back instead of refusing the
 * request: a refusal there would answer a real account differently from an
 * unknown address. Charging later also means a stranger's guesses add no rows.
 *
 * A stranger can use up the owner's allowance. That must not lock the owner
 * out, so a slot comes back (30 minutes) sooner than a link expires
 * ({@link AUTH_LINK_LIFETIME_MS}) and a new link does not cancel the
 * earlier ones: whenever a reset or verification mail is held back, the one before it still works.
 * Each kind has its own allowance for the same reason. Keep the refill period
 * of `authMailPerRecipient` below the link lifetime.
 */

import { v, type Infer } from 'convex/values';
import { APIError, createAuthMiddleware, getIP } from 'better-auth/api';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { isPrivateOrLoopbackIp } from '@owlat/shared/ipAddress';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { rateLimiter } from '../lib/rateLimiter';
import { logWarn } from '../lib/runtimeLog';
import { throwRateLimited } from '../_utils/errors';

/** How long a reset, verification or email-change link works. The mails name this time. */
export const AUTH_LINK_LIFETIME_MS = 60 * 60_000;

const authMailKind = v.union(
	v.literal('passwordReset'),
	v.literal('verification'),
	v.literal('emailChangeApproval'),
	v.literal('emailChangeVerification'),
	v.literal('adminVerificationResend')
);
export type AuthMailKind = Infer<typeof authMailKind>;

/** The address's digest, not the address: limiter rows sit outside account erasure. */
function recipientKey(kind: AuthMailKind, recipient: string): string {
	return `${kind}:${redactEmailAddress(recipient)}`;
}

/**
 * Take one slot of the recipient's allowance. True when there is none left and
 * the mail must not go out.
 */
export const isHeldBack = internalMutation({
	args: { kind: authMailKind, recipient: v.string() },
	handler: async (ctx, { kind, recipient }): Promise<boolean> => {
		const { ok } = await rateLimiter.limit(ctx, 'authMailPerRecipient', {
			key: recipientKey(kind, recipient),
		});
		if (!ok) {
			logWarn(
				`[auth] held back a ${kind} mail to ${redactEmailAddress(recipient)}: its allowance is used up`
			);
		}
		return !ok;
	},
});

/**
 * An admin's resend has an allowance of its own, so requests from strangers
 * cannot block it, and it refuses openly: the admin already knows the account
 * exists and is told the mail did not go out.
 */
export const chargeAdminResend = internalMutation({
	args: { recipient: v.string() },
	handler: async (ctx, { recipient }): Promise<void> => {
		const { ok, retryAfter } = await rateLimiter.limit(ctx, 'authMailPerRecipient', {
			key: recipientKey('adminVerificationResend', recipient),
		});
		if (ok) return;
		const minutes = Math.ceil(retryAfter / 60_000);
		throwRateLimited(
			`Verification emails for this member were requested several times. Try again in ${minutes} min, or mark the email as verified.`,
			Math.ceil(retryAfter / 1000)
		);
	},
});

/** Take one slot of a client's allowance; the wait in ms when there is none left. */
export const chargeClient = internalMutation({
	args: { path: v.string(), ip: v.string() },
	handler: async (ctx, { path, ip }): Promise<number | null> => {
		const { ok, retryAfter } = await rateLimiter.limit(ctx, 'authMailPerIp', {
			key: `${path}:${ip}`,
		});
		return ok ? null : retryAfter;
	},
});

/** The endpoints that mail an address the caller types, with no session needed. */
const ANONYMOUS_MAIL_PATHS = new Set(['/request-password-reset', '/send-verification-email']);

/**
 * Whether an address in the form `getIP` returns it is public. It expands IPv6
 * and cuts it to its /64, so `::1` arrives as all zeros and only the global
 * unicast range (2000::/3) can be told apart.
 */
function isPublicIp(ip: string): boolean {
	return ip.includes(':') ? /^[23]/.test(ip) : !isPrivateOrLoopbackIp(ip);
}

/**
 * BetterAuth before-hook: the stored per-client limit on the endpoints above.
 * It runs before any account lookup, so its refusal says nothing about the
 * address.
 *
 * It applies only to an address that names one client. With no trusted header
 * there is none, and the web app's `/api/auth` proxy passes on the address of
 * the reverse proxy in front of it, which is private in the shipped setup. A
 * stored bucket on either would be shared by everyone, and one caller could
 * keep the whole installation from resetting a password. A proxy with a public
 * address belongs in `RATE_LIMIT_TRUSTED_PROXIES`, which `getIP` skips.
 */
export function limitAuthMailPerClient(ctx: ActionCtx) {
	return createAuthMiddleware(async (request) => {
		if (!request.request || !ANONYMOUS_MAIL_PATHS.has(request.path)) return;
		const ip = getIP(request.request, request.context.options);
		if (!ip || !isPublicIp(ip)) return;
		const retryAfter = await ctx.runMutation(internal.auth.authMailLimit.chargeClient, {
			path: request.path,
			ip,
		});
		if (retryAfter === null) return;
		throw new APIError(
			'TOO_MANY_REQUESTS',
			{ message: 'Too many requests. Please try again later.' },
			{ 'X-Retry-After': String(Math.ceil(retryAfter / 1000)) }
		);
	});
}
