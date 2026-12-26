/**
 * How much auth mail one address can be sent.
 *
 * Anyone who knows an address can ask for its password-reset or verification
 * mail, so without a cap a stranger could fill that inbox from the domain that
 * carries login mail. The limit per client (`attemptLimit.ts`) does not cover
 * that: it is absent where clients cannot be told apart, and a stranger can use
 * many addresses.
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
import { redactEmailAddress } from '@owlat/shared/logRedaction';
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
