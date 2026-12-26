import type { AppLocale } from '@owlat/shared/appLocales';
import { linkEmailCopy } from '../lib/linkEmailCopy';
import {
	accountVerificationEmail,
	newLoginEmailVerificationEmail,
	type SystemEmailContent,
} from '../lib/systemEmails';

/**
 * Which email BetterAuth's single `sendVerificationEmail` hook should send.
 *
 * The hook serves two flows that need different words: confirming a new
 * account's address (sign-up, a resend, a sign-in attempt while unverified)
 * and the final hop of a login-email change. BetterAuth passes no flag, but it
 * signs the change-email token with `updateTo`, the address being claimed, and
 * the account tokens without it. The token was minted by this server a moment
 * ago, so its payload is read here without checking the signature; nothing is
 * authorized on it, it only picks the copy.
 */
export function verificationEmailFor(params: {
	user: { name?: string; email: string };
	url: string;
	token: string;
	locale: AppLocale;
}): { subject: string; content: SystemEmailContent } {
	const { url, locale } = params;
	const copy = linkEmailCopy(locale);
	const displayName = params.user.name || params.user.email;
	if (isEmailChangeToken(params.token)) {
		return {
			subject: copy.newLoginEmail.subject,
			content: newLoginEmailVerificationEmail(displayName, params.user.email, url, locale),
		};
	}
	return {
		subject: copy.accountVerification.subject,
		content: accountVerificationEmail(displayName, params.user.email, url, locale),
	};
}

export function isEmailChangeToken(token: string): boolean {
	const payload = token.split('.')[1];
	if (!payload) return false;
	try {
		const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
		const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
		const claims: unknown = JSON.parse(atob(padded));
		return (
			typeof claims === 'object' &&
			claims !== null &&
			typeof (claims as { updateTo?: unknown }).updateTo === 'string'
		);
	} catch {
		return false;
	}
}
