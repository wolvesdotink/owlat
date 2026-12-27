import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getClientIp } from '../../lib/publicRateLimit';
import type * as RuntimeLog from '../../lib/runtimeLog';
import { resolveBetterAuthIpAddressConfig, withVerifiedClientIp } from '../ipAddress';

/**
 * GHSA-vq6p-3982-9fmm: the public-endpoint limiter and the sign-in /
 * password-reset limiter must agree, for every RATE_LIMIT_TRUSTED_PROXY mode,
 * on whether a forwarded client-IP header is trusted. The sign-in side runs a
 * real BetterAuth instance behind the same wrapper the `/api/auth/*` route uses,
 * and reads the client address BetterAuth's `getIP` resolved from its limiter key.
 * `attemptLimit.integration.test.ts` covers the limits themselves.
 */

vi.mock('../../lib/runtimeLog', async (importOriginal) => {
	const actual = await importOriginal<typeof RuntimeLog>();
	return { ...actual, logWarn: vi.fn() };
});

afterEach(() => {
	vi.unstubAllEnvs();
});

const SECRET = 'proxy-shared-secret';
const CF_IP = '203.0.113.10';
const REAL_IP = '203.0.113.20';
const XFF_IP = '203.0.113.30';
// Under NODE_ENV=test BetterAuth substitutes this when no client IP resolves;
// in production there is none, and the per-client limit does not apply.
const NO_CLIENT_IP = '127.0.0.1';

/** A BetterAuth instance configured from the current env, as the route serves it. */
function authRoute() {
	const keys: string[] = [];
	const storage = {
		get: async () => null,
		set: async () => {},
		consume: async (key: string) => {
			keys.push(key);
			return { allowed: true, retryAfter: null };
		},
	};
	const auth = betterAuth({
		baseURL: 'https://deployment.convex.site',
		secret: 'test-secret-with-enough-entropy-0123456789',
		database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
		emailAndPassword: { enabled: true, sendResetPassword: async () => {} },
		rateLimit: { enabled: true, customStorage: storage },
		advanced: { ipAddress: resolveBetterAuthIpAddressConfig() },
		logger: { disabled: true },
	});
	return { keys, handler: withVerifiedClientIp(auth).handler };
}

function authRequest(path: string, headers: Record<string, string>, body: unknown): Request {
	return new Request(`https://deployment.convex.site/api/auth${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
}

const signIn = (headers: Record<string, string>) =>
	authRequest('/sign-in/email', headers, {
		email: 'nobody@example.com',
		password: 'not-the-password-1234',
	});

const keyIp = (key: string | undefined) => key?.split('|')[0];

describe('public and sign-in limiters agree on forwarded-header trust', () => {
	const modes = [undefined, 'cloudflare', 'xrealip', 'xforwarded', 'leftmost'];
	const configuredSecrets = [undefined, SECRET];
	const presentedSecrets = [undefined, SECRET, 'not-the-secret'];
	const expectedIp: Record<string, string> = {
		cloudflare: CF_IP,
		xrealip: REAL_IP,
		xforwarded: XFF_IP,
	};

	const TRUST_CASES = modes.flatMap((mode) =>
		configuredSecrets.flatMap((configured) =>
			presentedSecrets.map(
				(presented) =>
					[
						`mode=${mode ?? 'unset'} secret=${configured ? 'set' : 'unset'} presented=${presented ?? 'none'}`,
						mode,
						configured,
						presented,
					] as const
			)
		)
	);
	it.each(TRUST_CASES)('%s', async (_title, mode, configured, presented) => {
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', mode ?? '');
		vi.stubEnv('RATE_LIMIT_PROXY_SECRET', configured ?? '');
		const headers: Record<string, string> = {
			'CF-Connecting-IP': CF_IP,
			'X-Real-IP': REAL_IP,
			'X-Forwarded-For': XFF_IP,
			...(presented ? { 'X-Owlat-Proxy-Secret': presented } : {}),
		};

		const publicIp = getClientIp(
			new Request('https://deployment.convex.site/forms/abc', { headers })
		);
		const route = authRoute();
		await route.handler(signIn(headers));
		const loginIp = keyIp(route.keys[0]);

		const publicTrusted = publicIp !== 'unknown';
		const loginTrusted = loginIp !== NO_CLIENT_IP;
		expect(loginTrusted).toBe(publicTrusted);
		if (publicTrusted) {
			expect(publicIp).toBe(expectedIp[mode!]);
			expect(loginIp).toBe(publicIp);
		}
		const verified = configured !== undefined && presented === configured;
		const shouldTrust =
			mode === 'xforwarded' || ((mode === 'cloudflare' || mode === 'xrealip') && verified);
		expect(publicTrusted).toBe(shouldTrust);
	});
});

describe('advisory when an unverified header is removed', () => {
	it('logs once per instance, and not for a verified request', async () => {
		vi.resetModules();
		const { withVerifiedClientIp: wrap } = await import('../ipAddress');
		const { logWarn } = await import('../../lib/runtimeLog');
		vi.mocked(logWarn).mockClear();
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', 'xrealip');
		vi.stubEnv('RATE_LIMIT_PROXY_SECRET', SECRET);
		const seen: Array<string | null> = [];
		const route = wrap({
			handler: async (request: Request) => {
				seen.push(request.headers.get('X-Real-IP'));
				return new Response(null, { status: 204 });
			},
		});

		await route.handler(signIn({ 'X-Real-IP': REAL_IP, 'X-Owlat-Proxy-Secret': SECRET }));
		expect(logWarn).not.toHaveBeenCalled();
		await route.handler(signIn({ 'X-Real-IP': REAL_IP }));
		await route.handler(signIn({ 'X-Real-IP': REAL_IP, 'X-Owlat-Proxy-Secret': 'wrong' }));

		expect(seen).toEqual([REAL_IP, null, null]);
		expect(logWarn).toHaveBeenCalledTimes(1);
		expect(String(vi.mocked(logWarn).mock.calls[0]?.[0])).toContain('web app origin');
	});
});
