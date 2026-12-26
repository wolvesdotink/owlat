/**
 * The instance's default sender, read by the system mails that go out under
 * it (the DOI confirmation and the delivery test).
 */
import { v } from 'convex/values';
import { shippedLocaleOf, type AppLocale } from '@owlat/shared/appLocales';
import { internalQuery, type QueryCtx } from '../_generated/server';
import { findContactByConfirmationToken, isFormTokenDisabled } from './doiLifecycle';
import { DOI_TOKEN_TTL_MS } from './doiLifecycleReducer';
import { normalizeEmail } from '../lib/inputGuards';
import { isSuppressed } from '../lib/suppression';
import { batchGet } from '../_utils/batchLoader';
import { isOnSince, MAX_SIGNUPS_PER_TOKEN } from '../forms/confirmationQueue';
import { checkEmailDomainVerification } from '../domains/domains';

/** The instance's default sender name and address, from its settings row. */
export async function readTeamInfo(ctx: QueryCtx) {
	// Get instance settings for default sender info
	const settings = await ctx.db.query('instanceSettings').first();

	return {
		name: settings?.defaultFromName ?? null,
		defaultFromName: settings?.defaultFromName ?? null,
		defaultFromEmail: settings?.defaultFromEmail ?? null,
	};
}

export const getTeamInfo = internalQuery({
	args: {},
	handler: async (ctx) => await readTeamInfo(ctx),
});

/** The one sending-domain verdict, for an action that sends under the default sender. */
export const getSenderDomainVerification = internalQuery({
	args: { email: v.string() },
	handler: async (ctx, args) => await checkEmailDomainVerification(ctx, args.email),
});

/** Whether the double opt-in mail may go to `email`, and until when its link works. */
export const getConfirmationDelivery = internalQuery({
	args: { email: v.string(), token: v.string() },
	handler: async (ctx, args) => {
		const contact = await findContactByConfirmationToken(ctx, args.token);
		return {
			isSuppressed: await isSuppressed(ctx, args.email, { scope: 'transactional' }),
			expiresAt: contact?.doiTokenExpiresAt ?? Date.now() + DOI_TOKEN_TTL_MS,
		};
	},
});

/**
 * Whether a double opt-in mail to `email` that was refused should still be tried
 * again: the contact waits on this token, still has that address and may get mail
 * there, and a form that asked for it is still on. Turning a form off is how an
 * operator stops a flood of signups, but the forms of one contact's signups share
 * the token, so one of them being off does not end the mail for the others.
 */
export const isMailStillWanted = internalQuery({
	args: { email: v.string(), token: v.string() },
	handler: async (ctx, { email, token }): Promise<boolean> => {
		const contact = await findContactByConfirmationToken(ctx, token);
		if (!contact?.email || contact.deletedAt !== undefined) return false;
		if (contact.doiStatus !== 'pending') return false;
		if (normalizeEmail(contact.email) !== normalizeEmail(email)) return false;
		if (await isSuppressed(ctx, email, { scope: 'transactional' })) return false;
		if (await isFormTokenDisabled(ctx, token)) return false;
		const signups = await waitingSignups(ctx, token).take(MAX_SIGNUPS_PER_TOKEN);
		if (signups.length === 0) return true;
		// The signup that got the token issued was made then, or waits for a mail due
		// then. Signups carried over from an earlier token had a mail of their own.
		// Without such a signup the mail is a resend, which is for all of them.
		const issuedAt = (contact.doiTokenExpiresAt ?? 0) - DOI_TOKEN_TTL_MS;
		const isResend = !signups.some(
			(signup) => signup.submittedAt === issuedAt || signup.confirmationEmailSentAt === issuedAt
		);
		const waiting = signups.filter(
			(signup) =>
				isResend || signup.submittedAt >= issuedAt || signup.confirmationEmailSentAt === issuedAt
		);
		const forms = await batchGet(
			ctx,
			waiting.map((signup) => signup.formEndpointId)
		);
		// Only a form turned off after the resend ends a resent mail.
		return waiting.some((signup) =>
			isOnSince(
				forms.get(signup.formEndpointId),
				isResend ? Math.max(signup.submittedAt, issuedAt) : signup.submittedAt
			)
		);
	},
});

/** The form signups that wait for `token` to be confirmed, latest first. */
function waitingSignups(ctx: QueryCtx, token: string) {
	return ctx.db
		.query('formSubmissions')
		.withIndex('by_confirmation_token_and_status', (q) =>
			q.eq('confirmationToken', token).eq('status', 'pending_confirmation')
		)
		.order('desc');
}

/**
 * The language of the double opt-in mail that carries `token`: the one of the
 * latest form signup waiting on it, else the contact's, else English. Read when
 * the mail goes out, so a delayed or repeated mail keeps the signup's language.
 */
export const getConfirmationLocale = internalQuery({
	args: { token: v.string() },
	handler: async (ctx, args): Promise<AppLocale> => {
		const signup = await waitingSignups(ctx, args.token).first();
		if (signup?.locale) return signup.locale;
		const contact = await findContactByConfirmationToken(ctx, args.token);
		return shippedLocaleOf(contact?.language) ?? 'en';
	},
});
