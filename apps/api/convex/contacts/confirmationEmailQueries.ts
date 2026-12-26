/**
 * The instance's default sender, read by the system mails that go out under
 * it (the DOI confirmation and the delivery test).
 */
import { v } from 'convex/values';
import { shippedLocaleOf, type AppLocale } from '@owlat/shared/appLocales';
import { internalQuery, type QueryCtx } from '../_generated/server';
import { findContactByConfirmationToken } from './doiLifecycle';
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

/**
 * The language of the double opt-in mail that carries `token`: the one of the
 * latest form signup waiting on it, else the contact's, else English. Read when
 * the mail goes out, so a delayed or repeated mail keeps the signup's language.
 */
export const getConfirmationLocale = internalQuery({
	args: { token: v.string() },
	handler: async (ctx, args): Promise<AppLocale> => {
		const signup = await ctx.db
			.query('formSubmissions')
			.withIndex('by_confirmation_token_and_status', (q) =>
				q.eq('confirmationToken', args.token).eq('status', 'pending_confirmation')
			)
			.order('desc')
			.first();
		if (signup?.locale) return signup.locale;
		const contact = await findContactByConfirmationToken(ctx, args.token);
		return shippedLocaleOf(contact?.language) ?? 'en';
	},
});
