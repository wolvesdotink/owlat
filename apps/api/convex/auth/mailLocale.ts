/**
 * The language of an account mail (password reset, address confirmation, email
 * change, invitation).
 */

import {
	acceptedLocaleOf,
	LOCALE_COOKIE,
	shippedLocaleOf,
	type AppLocale,
} from '@owlat/shared/appLocales';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';

/**
 * The language the page behind a request was shown in: the web app's language
 * cookie, else what the browser asks for. The desktop app calls from another
 * origin and sends no cookie.
 */
function requestLocale(request: Request | undefined): AppLocale | undefined {
	const cookie = request?.headers
		.get('cookie')
		?.split(';')
		.map((entry) => entry.trim().split('='))
		.find(([name]) => name === LOCALE_COOKIE)?.[1];
	return shippedLocaleOf(cookie) ?? acceptedLocaleOf(request?.headers.get('accept-language'));
}

/**
 * The language `authUserId` saved, else the one of the request they (or, for a
 * password reset, whoever knows their address) made, else English.
 */
export async function accountMailLocale(
	ctx: ActionCtx,
	authUserId: string,
	request: Request | undefined
): Promise<AppLocale> {
	const [saved] = await ctx.runQuery(internal.auth.userProfiles.localesOf, {
		authUserIds: [authUserId],
	});
	return shippedLocaleOf(saved?.locale) ?? requestLocale(request) ?? 'en';
}
