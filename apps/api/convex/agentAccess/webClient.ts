/**
 * Calls a route of the web app as the person an API key acts as. The route
 * takes their token as a bearer credential (`apps/web/server/utils/
 * authedConvexClient.ts`) and keeps its CSRF check, so a token pair is fetched
 * first, as a browser tab does.
 */

import { isRecord } from '@owlat/shared/utils/guards';
import { getOptional } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import type { OperationOutcome } from './runOperation';

/** nuxt-csurf's cookie; it has the prefix only over HTTPS builds. */
const CSRF_COOKIE = /(?:__Host-)?csrf=[^;,\s]+/;

const unreachable: OperationOutcome = {
	ok: false,
	message:
		'The web server could not be reached from the backend, so nothing was sent to it. SITE_URL must be an address the backend can open. A person can change this in the settings instead.',
};

async function csrfPair(origin: string): Promise<{ token: string; cookie: string } | null> {
	const response = await fetch(new URL('/api/csrf-token', origin));
	const body: unknown = await response.json().catch(() => null);
	const token = isRecord(body) ? body['token'] : undefined;
	const cookie = CSRF_COOKIE.exec(response.headers.get('set-cookie') ?? '')?.[0];
	return typeof token === 'string' && cookie ? { token, cookie } : null;
}

export async function callWebOperation(
	path: string,
	args: Record<string, unknown>,
	token: string
): Promise<OperationOutcome> {
	const origin = getOptional('SITE_URL');
	if (!origin) return unreachable;
	const csrf = await csrfPair(origin).catch((error: unknown) => {
		logError('[agent access] web server unreachable', { error: String(error) });
		return null;
	});
	if (!csrf) return unreachable;

	const response = await fetch(new URL(path, origin), {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			Cookie: csrf.cookie,
			'csrf-token': csrf.token,
		},
		body: JSON.stringify(args),
		redirect: 'error',
	});
	const body: unknown = await response.json().catch(() => null);
	if (response.ok) return { ok: true, result: body };
	const message = isRecord(body) && typeof body['message'] === 'string' ? body['message'] : null;
	return { ok: false, message: message ?? `The web server answered ${response.status}.` };
}
