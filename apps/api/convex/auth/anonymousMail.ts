/**
 * Requests for a mail to an address the caller types, with no session: the
 * password reset and the confirmation mail.
 *
 * Whoever asks must not learn whether the address has an account. So the answer
 * is the same for every address and is given before the account is looked up:
 * the request only schedules `anonymousMailSend.ts`, which does the rest. Work
 * that depends on the account does not belong in this hook. It would show in the
 * response time, and a mail that cannot be sent would show as an error. A body
 * the endpoint does not accept is refused here, by the endpoint's own schema: a
 * later hook could repair it, and the endpoint would then look the account up.
 *
 * A refused mail is therefore reported to the operator, in the backend's log.
 * Someone signed in who asks for the confirmation mail of their own account
 * still gets the error: BetterAuth serves a session only its own address.
 */

import type { BetterAuthPlugin } from 'better-auth';
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
	requestPasswordReset,
	sendVerificationEmail,
} from 'better-auth/api';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import { requestLocale } from './mailLocale';

function invalidBody(): APIError {
	return new APIError('BAD_REQUEST', {
		message: 'Invalid request body',
		code: 'VALIDATION_ERROR',
	});
}

export function answerBeforeLookup(ctx: ActionCtx) {
	return {
		id: 'anonymous-mail',
		hooks: {
			before: [
				{
					matcher: ({ path }) => path === '/request-password-reset',
					handler: createAuthMiddleware(async (request) => {
						// No HTTP request: the scheduled function calls the endpoint itself.
						if (!request.request) return;
						const body = requestPasswordReset.options.body.safeParse(request.body);
						if (!body.success) throw invalidBody();
						await ctx.scheduler.runAfter(0, internal.auth.anonymousMailSend.send, {
							kind: 'passwordReset',
							email: body.data.email,
							pageLocale: requestLocale(request.request),
						});
						return request.json({
							status: true,
							message: 'If this email exists in our system, check your email for the reset link',
						});
					}),
				},
				{
					matcher: ({ path }) => path === '/send-verification-email',
					handler: createAuthMiddleware(async (request) => {
						if (!request.request) return;
						const body = sendVerificationEmail.options.body.safeParse(request.body);
						if (!body.success) throw invalidBody();
						// The desktop app sends its cookies in a header of its own, which
						// `crossDomain` copies for the endpoint only.
						const headers = new Headers(request.headers);
						const desktopCookie = headers.get('better-auth-cookie');
						if (desktopCookie) headers.append('cookie', desktopCookie);
						if (await getSessionFromCtx({ ...request, headers })) return;
						await ctx.scheduler.runAfter(0, internal.auth.anonymousMailSend.send, {
							kind: 'verification',
							email: body.data.email,
							callbackURL: body.data.callbackURL,
							pageLocale: requestLocale(request.request),
						});
						return request.json({ status: true });
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
}
