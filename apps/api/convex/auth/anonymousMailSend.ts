/** The part of `anonymousMail.ts` that runs after the answer: look the account up and send. */

import { v } from 'convex/values';
import { internalAction, type ActionCtx } from '../_generated/server';
import { appLocaleValidator, type AppLocale } from '../lib/convexValidators';
import { createAuth } from './auth';

export type AnonymousMailRequest = {
	kind: 'passwordReset' | 'verification';
	email: string;
	callbackURL?: string;
	pageLocale?: AppLocale;
};

export async function sendAnonymousMail(
	ctx: ActionCtx,
	{ kind, email, callbackURL, pageLocale }: AnonymousMailRequest
): Promise<null> {
	const { api } = createAuth(ctx, { pageLocale });
	if (kind === 'passwordReset') await api.requestPasswordReset({ body: { email } });
	else await api.sendVerificationEmail({ body: { email, callbackURL } });
	return null;
}

export const send = internalAction({
	args: {
		kind: v.union(v.literal('passwordReset'), v.literal('verification')),
		email: v.string(),
		callbackURL: v.optional(v.string()),
		// The language of the page the request came from.
		pageLocale: v.optional(appLocaleValidator),
	},
	handler: sendAnonymousMail,
});
