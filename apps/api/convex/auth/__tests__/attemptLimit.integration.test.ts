import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { components } from '../../_generated/api';
import type { ActionCtx } from '../../_generated/server';
import { createAuthOptions } from '../auth';
import { verifyCurrentUserPassword } from '../passwordReauth';
import { authRouteHarness, type SentEmail } from './authRouteHarness';

/**
 * How often a stranger can guess a secret, driven through the instance the
 * `/api/auth/*` route serves, with a fresh instance per request. One vitest
 * process keeps module memory between requests, which Convex does not, so a
 * limiter that counts there must be off for these tests to mean anything: every
 * refusal below comes from a stored count.
 */

const MINUTE = 60_000;
const PASSWORD = 'correct-horse-battery';
const ADA = 'ada@owlat.example';

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 9) });
	vi.stubEnv('OWLAT_DEV_MODE', 'false');
	vi.stubEnv('SITE_URL', 'https://owlat.example');
	vi.stubEnv('DEFAULT_FROM_DOMAIN', 'owlat.example');
	vi.stubEnv('CONVEX_SITE_URL', 'https://api.owlat.example');
	vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', 'xforwarded');
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it('keeps no count in module memory', () => {
	expect(createAuthOptions({} as ActionCtx).rateLimit).toEqual({ enabled: false });
});

const from = (n: number) => ({ 'x-forwarded-for': `203.0.113.${n}` });

async function harness(sent?: SentEmail[]) {
	const h = authRouteHarness(sent);
	const adaId = await h.createAccount(ADA, PASSWORD);
	const signIn = (email: string, password: string, headers: Record<string, string> = {}) =>
		h.post('/sign-in/email', { email, password }, headers);
	const guess = (email: string, headers?: Record<string, string>) =>
		signIn(email, 'not-the-password', headers);
	/** `count` guesses, each from another client. */
	const guessFromMany = async (email: string, count: number) => {
		const statuses: number[] = [];
		for (let i = 1; i <= count; i += 1) statuses.push((await guess(email, from(i))).status);
		return statuses;
	};
	return { ...h, adaId, signIn, guess, guessFromMany };
}

const times = <T>(count: number, value: T) => Array<T>(count).fill(value);

describe('password sign-in', () => {
	it('refuses one client after three guesses in ten seconds, whatever the address', async () => {
		const h = await harness();
		for (let i = 0; i < 3; i += 1) {
			expect((await h.guess(`nobody-${i}@owlat.example`, from(7))).status).toBe(401);
		}
		const refused = await h.guess(ADA, from(7));
		expect(refused).toMatchObject({ status: 429, retryAfter: '4' });
		expect(await h.guess('nobody@owlat.example', from(7))).toEqual(refused);

		expect((await h.guess(ADA, from(8))).status).toBe(401);
		vi.setSystemTime(Date.now() + 10_000);
		expect((await h.guess(ADA, from(7))).status).toBe(401);
	});

	it('refuses the eleventh guess at an account, from any client, until a slot returns', async () => {
		const h = await harness();
		expect(await h.guessFromMany(ADA, 12)).toEqual([...times(10, 401), 429, 429]);
		// Another spelling of the address is the same account.
		expect((await h.guess('ADA@Owlat.Example', from(50))).status).toBe(429);
		// Another account is not affected.
		expect((await h.guess('grace@owlat.example', from(51))).status).toBe(401);

		vi.setSystemTime(Date.now() + 3 * MINUTE);
		expect(await h.guessFromMany(ADA, 2)).toEqual([401, 429]);
	});

	it.each([
		['no trusted proxy is configured', '', {}],
		[
			'the address is the reverse proxy in front',
			'xforwarded',
			{ 'x-forwarded-for': '172.18.0.5' },
		],
		[
			'the proxy in front has a carrier-range address',
			'xforwarded',
			{ 'x-forwarded-for': '100.64.0.5' },
		],
		['the proxy header is not verified', 'xrealip', { 'x-real-ip': '203.0.113.7' }],
	])('holds per account, and only there, when %s', async (_title, mode, headers) => {
		const h = await harness();
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', mode);
		const statuses: number[] = [];
		for (let i = 0; i < 12; i += 1) statuses.push((await h.guess(ADA, headers)).status);
		expect(statuses).toEqual([...times(10, 401), 429, 429]);
		expect((await h.guess('grace@owlat.example', headers)).status).toBe(401);
	});

	it('answers an address without an account exactly the same', async () => {
		const h = await harness();
		const answers = async (email: string) => {
			const out = [];
			for (let i = 1; i <= 12; i += 1) out.push(await h.guess(email, from(i)));
			return out;
		};
		const known = await answers(ADA);
		vi.setSystemTime(Date.now() + MINUTE);
		expect(await answers('nobody@owlat.example')).toEqual(known);
	});

	it('never counts a correct password', async () => {
		const h = await harness();
		for (let i = 1; i <= 15; i += 1) {
			expect((await h.signIn(ADA, PASSWORD, from(i))).status).toBe(200);
		}
		expect(await h.guessFromMany(ADA, 11)).toEqual([...times(10, 401), 429]);
	});

	it('lets a browser that signed in before in while strangers guess, with a limit of its own', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD, from(1));
		expect(await h.guessFromMany(ADA, 11)).toEqual([...times(10, 401), 429]);

		expect((await h.signIn(ADA, PASSWORD, from(60))).status).toBe(429);
		expect((await h.signIn(ADA, PASSWORD, { ...from(61), cookie })).status).toBe(200);

		const known: number[] = [];
		for (let i = 1; i <= 11; i += 1) {
			known.push((await h.guess(ADA, { ...from(100 + i), cookie })).status);
		}
		expect(known).toEqual([...times(10, 401), 429]);
		// The cookie says nothing for another account.
		expect(await h.guessFromMany('grace@owlat.example', 10)).toEqual(times(10, 401));
		expect((await h.guess('grace@owlat.example', { ...from(90), cookie })).status).toBe(429);
	});

	it('knows the desktop app, which sends its cookies in a header of its own', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD, from(1));
		await h.guessFromMany(ADA, 10);
		const desktop = { ...from(60), 'better-auth-cookie': cookie };
		expect((await h.signIn(ADA, PASSWORD, desktop)).status).toBe(200);
	});

	it('keeps the allowances of two known browsers apart', async () => {
		const h = await harness();
		const { cookie: laptop } = await h.signIn(ADA, PASSWORD, from(1));
		const { cookie: phone } = await h.signIn(ADA, PASSWORD, from(2));
		for (let i = 1; i <= 10; i += 1) await h.guess(ADA, { ...from(100 + i), cookie: laptop });
		await h.guessFromMany(ADA, 10);
		expect((await h.guess(ADA, { ...from(60), cookie: laptop })).status).toBe(429);
		expect((await h.signIn(ADA, PASSWORD, { ...from(61), cookie: phone })).status).toBe(200);
	});

	it('forgets every other browser when the password changes', async () => {
		const h = await harness();
		const { cookie: other } = await h.signIn(ADA, PASSWORD, from(1));
		const { cookie: own } = await h.signIn(ADA, PASSWORD, from(2));
		const changed = await h.post(
			'/change-password',
			{ currentPassword: PASSWORD, newPassword: 'a-brand-new-password', revokeOtherSessions: true },
			{ cookie: own }
		);
		expect(changed.status).toBe(200);
		await h.guessFromMany(ADA, 10);
		expect((await h.guess(ADA, { ...from(60), cookie: other })).status).toBe(429);
		expect((await h.guess(ADA, { ...from(61), cookie: own })).status).toBe(429);
		const signedIn = await h.signIn(ADA, 'a-brand-new-password', {
			...from(62),
			cookie: changed.cookie,
		});
		expect(signedIn.status).toBe(200);
	});

	it('lets a new browser in after a password reset, whoever keeps guessing', async () => {
		const sent: SentEmail[] = [];
		const h = await harness(sent);
		await h.guessFromMany(ADA, 11);
		await h.post('/request-password-reset', { email: ADA }, from(60));
		const token = /reset-password\?token=([\w-]+)/.exec(JSON.stringify(sent[0]))![1]!;
		const reset = await h.post('/reset-password', { token, newPassword: 'a-brand-new-password' });
		expect(reset.status).toBe(200);
		const signIn = (headers: Record<string, string>) =>
			h.signIn(ADA, 'a-brand-new-password', headers);
		expect((await signIn(from(61))).status).toBe(429);
		expect((await signIn({ ...from(62), cookie: reset.cookie })).status).toBe(200);
	});

	it('does not take a known-browser cookie the server did not sign', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD, from(1));
		const forged = cookie.replace(/(known_browser=[^;]*)\.[^;.]*/, '$1.forged');
		expect(forged).not.toBe(cookie);
		await h.guessFromMany(ADA, 10);
		expect((await h.guess(ADA, { ...from(70), cookie: forged })).status).toBe(429);
	});

	it('reads no account for a made-up known-browser cookie, so timing says nothing', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD, from(1));
		const name = /[^; ]*known_browser/.exec(cookie)![0];
		await h.guessFromMany(ADA, 10);
		const reads = vi.spyOn(h.ctx, 'runQuery');
		const readsFor = async (headers: Record<string, string>) => {
			reads.mockClear();
			expect((await h.guess(ADA, headers)).status).toBe(429);
			return reads.mock.calls.length;
		};
		const without = await readsFor(from(70));
		expect(await readsFor({ ...from(71), cookie: `${name}=made.up.marker` })).toBe(without);
	});

	it('lets one of many parallel guesses take the last slot', async () => {
		const h = await harness();
		await h.guessFromMany(ADA, 9);
		const parallel = await Promise.all([1, 2, 3, 4, 5].map((n) => h.guess(ADA, from(100 + n))));
		expect(parallel.map(({ status }) => status).sort()).toEqual([401, ...times(4, 429)]);
	});
});

describe('the current password, asked for within a session', () => {
	const wrong = 'not-the-password';
	const change = { currentPassword: wrong, newPassword: 'a-brand-new-password' };

	it('has one limit for every endpoint that asks for it, apart from sign-ins', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD);
		await h.guessFromMany(ADA, 11);

		const attempt = [
			() => h.post('/change-password', change, { cookie }),
			() => h.post('/two-factor/enable', { password: wrong }, { cookie }),
			() => h.post('/two-factor/disable', { password: wrong }, { cookie }),
		];
		for (let i = 0; i < 10; i += 1) expect((await attempt[i % 3]!()).status).toBe(400);
		for (const endpoint of attempt) expect((await endpoint()).status).toBe(429);

		vi.setSystemTime(Date.now() + 3 * MINUTE);
		const changed = await h.post(
			'/change-password',
			{ ...change, currentPassword: PASSWORD },
			{ cookie }
		);
		expect(changed.status).toBe(200);
	});

	it('tells a confirmation prompt that it was refused, not that the password was wrong', async () => {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD);
		const asAda = {
			...h.ctx,
			auth: { getUserIdentity: async () => ({ subject: h.adaId }) },
		} as unknown as ActionCtx;
		expect(await verifyCurrentUserPassword(asAda, PASSWORD)).toBe('match');
		for (let i = 0; i < 10; i += 1) await h.post('/change-password', change, { cookie });
		expect(await verifyCurrentUserPassword(asAda, PASSWORD)).toBe('throttled');
		vi.setSystemTime(Date.now() + 3 * MINUTE);
		expect(await verifyCurrentUserPassword(asAda, wrong)).toBe('mismatch');
	});
});

describe('two-factor codes at sign-in', () => {
	/** An account with two-factor on, and a sign-in waiting for its code. */
	async function challenged() {
		const h = await harness();
		const { cookie } = await h.signIn(ADA, PASSWORD);
		await h.post('/two-factor/enable', { password: PASSWORD, method: 'totp' }, { cookie });
		const update = (model: string, update: Record<string, unknown>) =>
			h.t.mutation(components.betterAuth.adapter.updateMany, {
				input: { model, where: [], update },
				paginationOpts: { cursor: null, numItems: 10 },
			} as never);
		await update('user', { twoFactorEnabled: true });
		await update('twoFactor', { verified: true });
		const challenge = async () => (await h.signIn(ADA, PASSWORD)).cookie;
		// A backup code is never six zeros, so this guess is wrong for certain.
		const guessCode = async (cookie: string, n: number) =>
			(await h.post('/two-factor/verify-backup-code', { code: '000000' }, { ...from(n), cookie }))
				.status;
		return { challenge, guessCode };
	}

	it('ends a challenge after five wrong codes and pauses the account after ten', async () => {
		const { challenge, guessCode } = await challenged();
		const first = await challenge();
		const statuses: number[] = [];
		for (let n = 1; n <= 7; n += 1) statuses.push(await guessCode(first, n));
		expect(statuses).toEqual([...times(5, 401), 400, 401]);

		const second = await challenge();
		for (let n = 11; n <= 15; n += 1) expect(await guessCode(second, n)).toBe(401);
		const third = await challenge();
		expect(await guessCode(third, 21)).toBe(429);
		vi.setSystemTime(Date.now() + 15 * MINUTE + 1000);
		expect(await guessCode(await challenge(), 22)).toBe(401);
	});
});

describe('every other endpoint', () => {
	it('is limited per client without being listed', async () => {
		const h = await harness();
		const guessToken = (n: number) =>
			h.post(
				'/reset-password',
				{ token: `guess-${n}`, newPassword: 'a-brand-new-password' },
				from(7)
			);
		const statuses: number[] = [];
		for (let n = 0; n < 101; n += 1) statuses.push((await guessToken(n)).status);
		expect(statuses).toEqual([...times(100, 400), 429]);
	});
});
